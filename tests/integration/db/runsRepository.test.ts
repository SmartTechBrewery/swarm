import { eq, inArray } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { getDb } from '../../../src/db/client.js';
import {
	cancelWaitingDispatch,
	createDispatch,
	listDeferredRunsWithoutActiveDispatch,
	listWaitingDispatches,
} from '../../../src/db/repositories/dispatchesRepository.js';
import { deleteProjectFromDb } from '../../../src/db/repositories/projectsRepository.js';
import {
	appendRunOutputEvents,
	type CreateRunInput,
	cancelDeferredRunInDb,
	claimUpdatedHeadChecksRerun,
	clearRunRecovery,
	completeRun,
	countMergedPullRequestsByRepository,
	countRunningRunsForProject,
	countRunsByStatusAndPhase,
	countRunsSettledSinceByStatus,
	createFailedRun,
	createRun as createRunRow,
	createWorkerUpdateRun,
	failOrphanedRunningRuns,
	failStaleRunningRuns,
	findApprovedReviewRunForRearm,
	findBoardItemIdForTask,
	findCiDiagnosisForHead,
	findPullRequestProducerWorkerId,
	findStoredCommitSubject,
	findStoredPullRequestUrl,
	findStoredTaskBranch,
	findTaskIdForStoredTaskBranch,
	findUpdatedHeadReviewRun,
	getCompletedReviewRunForOrdinal,
	getLatestCompletedPlanningScope,
	getLatestRunForTask,
	getPendingReviewMergeFollowUps,
	getReviewAbsorbedForPullRequest,
	getRunByIdFromDb,
	getRunLogsFromDb,
	getRunOutputEvents,
	hasCompletedRunForTask,
	hasLiveRunForTask,
	hasResumableDeferredRun,
	hasRunForTask,
	hasUpdatedHeadChecksRerun,
	type ListRunsFilter,
	listOverdueRestartingWorkerUpdateRuns,
	listParkedApprovalsAtMergeHead,
	listResolveProblemAttempts,
	listResolveProblemAttemptsForHolders,
	listRunningBoardDrivenRunsForTask,
	listRunPassedOverWorkerIds,
	listRunsFromDb,
	listSnapshotRunsForProject,
	listTaskActivitySince,
	listWorkerUpdateRunsAwaitingComeBack,
	MAX_RUN_OUTPUT_BYTES,
	markReviewRunSuperseded,
	markRunUserTerminated,
	recordRunBranchHolder,
	recordRunCleanupBlocked,
	recordRunCommitUnavailableWorker,
	recordRunPreservedWorker,
	recordRunTransportLostWorker,
	resetRunToRunning,
	settleWorkerUpdateComeBack,
	settleWorkerUpdateRun,
	storeRunLogs,
	supersedeWorkerUpdateRun,
	updateReviewMergeOutcome,
	WORKER_UPDATE_RUN_KIND,
	WORKER_UPDATE_RUN_PHASE,
	WORKER_UPDATE_RUN_TIMEOUT_MS,
} from '../../../src/db/repositories/runsRepository.js';
import { createUser } from '../../../src/db/repositories/usersRepository.js';
import { removeWorker } from '../../../src/db/repositories/workersRepository.js';
import { runLogs, runs } from '../../../src/db/schema/runs.js';
import type { SwarmUser } from '../../../src/identity/schema.js';
import type { Worker } from '../../../src/identity/worker.js';
import { registerWorker } from '../../../src/identity/worker-service.js';
import type { CancellationOrigin } from '../../../src/queue/cancellation.js';
import type { SwarmJob } from '../../../src/queue/jobs.js';
import {
	abandonedReviewDiagnosis,
	type FailureDiagnosis,
} from '../../../src/worker/failure-diagnosis.js';
import {
	createMockPmWebhookJob,
	createMockScmEvent,
	createMockScmWebhookJob,
} from '../../helpers/factories.js';
import { truncateAll } from '../helpers/db.js';
import { seedProject } from '../helpers/seed.js';

// `runs.project_id` FKs `projects`, so every run needs a seeded project first.
const PROJECT_ID = 'proj-runs';
/** The repository `seedProject` below gives `PROJECT_ID`, i.e. what its runs act on. */
const REPO = 'jkwiecien/runs-repo';
/**
 * A second repository of the same project (issue #1108): `runs.repository` is free
 * text with no FK, so it needs no seed of its own.
 */
const OTHER_REPO = 'jkwiecien/runs-repo-mobile';

/**
 * `createRun` with the run's repository defaulted (issue #683), so the cases below
 * state only what they exercise. The tests that are *about* the column call
 * `createRunRow` directly.
 */
const createRun = (input: Omit<CreateRunInput, 'repository'> & { repository?: string }) =>
	createRunRow({ repository: REPO, ...input });

/** A registered worker plus the user who owns it — the attribution record's two ids. */
async function seedWorker(label: string): Promise<{ worker: Worker; owner: SwarmUser }> {
	const owner = await createUser({
		identifier: `${label}@example.com`,
		displayName: `Owner ${label}`,
	});
	const { worker } = await registerWorker({
		ownerUserId: owner.id,
		displayName: `worker-${label}`,
		capabilities: ['claude'],
	});
	return { worker, owner };
}

describe.skipIf(!process.env.SWARM_TEST_DB_AVAILABLE)('runsRepository (integration)', () => {
	beforeEach(async () => {
		await truncateAll();
		await seedProject({ id: PROJECT_ID, repo: 'jkwiecien/runs-repo' });
	});

	describe('live output events', () => {
		it('returns only events after the supplied cursor in emission order', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: 'live', phase: 'review' });
			await appendRunOutputEvents(id, [
				{ stream: 'stdout', content: 'first\n', emittedAt: new Date('2026-01-01T00:00:00Z') },
				{ stream: 'stderr', content: 'second\n', emittedAt: new Date('2026-01-01T00:00:01Z') },
			]);

			const first = await getRunOutputEvents(id, 0);
			expect(first.events.map((event) => event.content)).toEqual(['first\n', 'second\n']);
			const second = await getRunOutputEvents(id, first.events[0].id);
			expect(second.events.map((event) => event.content)).toEqual(['second\n']);
		});

		it('clips output at the durable per-run byte limit and marks it truncated', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: 'chatty', phase: 'review' });
			await getDb()
				.update(runs)
				.set({ outputBytes: MAX_RUN_OUTPUT_BYTES - 3 })
				.where(eq(runs.id, id));
			await appendRunOutputEvents(id, [
				{ stream: 'stdout', content: 'abcdef', emittedAt: new Date() },
			]);

			const output = await getRunOutputEvents(id, 0);
			expect(output.events[0].content).toBe('abc');
			expect(output.truncated).toBe(true);
		});
	});

	describe('createRun', () => {
		it('inserts a running row and resolves it by id', async () => {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '42',
				phase: 'implementation',
				workItemId: 'WI_42',
				workItemTitle: 'Fix the widget',
				workItemUrl: 'https://github.com/jkwiecien/runs-repo/issues/42',
				engine: 'claude',
			});

			const row = await getRunByIdFromDb(id);
			expect(row).toBeDefined();
			expect(row?.projectId).toBe(PROJECT_ID);
			expect(row?.taskId).toBe('42');
			expect(row?.phase).toBe('implementation');
			expect(row?.workItemId).toBe('WI_42');
			expect(row?.workItemTitle).toBe('Fix the widget');
			expect(row?.workItemUrl).toBe('https://github.com/jkwiecien/runs-repo/issues/42');
			expect(row?.status).toBe('running');
			// Engine is persisted at creation so the dashboard shows it while running (issue #169).
			expect(row?.engine).toBe('claude');
			// Columns only set at completion (or when a model override exists) stay null.
			expect(row?.model).toBeNull();
			expect(row?.completedAt).toBeNull();
			expect(row?.nextRetryAt).toBeNull();
			expect(row?.startedAt).toBeInstanceOf(Date);
		});

		it('stores null work-item metadata and a null engine when they are omitted', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '7', phase: 'review' });

			const row = await getRunByIdFromDb(id);
			expect(row?.workItemTitle).toBeNull();
			expect(row?.workItemUrl).toBeNull();
			expect(row?.engine).toBeNull();
		});

		it('returns undefined for an unknown run id', async () => {
			expect(await getRunByIdFromDb('00000000-0000-0000-0000-000000000000')).toBeUndefined();
		});

		it('records the dispatched worker and its owning user (issue #398)', async () => {
			const { worker, owner } = await seedWorker('attributed-create');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '398',
				phase: 'implementation',
				workerId: worker.id,
				workerUserId: owner.id,
				workerFencingToken: 7,
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBe(worker.id);
			expect(row?.workerUserId).toBe(owner.id);
			// The PR half of the record is only written at settle.
			expect(row?.producedPrUrl).toBeNull();
		});

		it('leaves the attribution user null for an unfederated run that records no worker', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '398-local', phase: 'review' });

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBeNull();
			expect(row?.workerUserId).toBeNull();
		});

		it('records the repository the run acts on (issue #683)', async () => {
			const id = await createRunRow({
				projectId: PROJECT_ID,
				repository: 'jkwiecien/other-repo',
				taskId: '683',
				phase: 'implementation',
			});

			const row = await getRunByIdFromDb(id);
			// Whatever the caller stated, not whatever the owning project happens to
			// hold — the point of the column once a project spans several repos.
			expect(row?.repository).toBe('jkwiecien/other-repo');
		});

		it('keeps the attribution user when the worker row is removed (issue #398)', async () => {
			// The reason the user id is denormalized onto the row rather than joined
			// through `workers.owner_user_id`: `worker_id` is ON DELETE SET NULL, so
			// removing the worker would otherwise erase the whole attribution.
			const { worker, owner } = await seedWorker('attributed-removed');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '398-removed',
				phase: 'implementation',
				workerId: worker.id,
				workerUserId: owner.id,
			});

			expect(await removeWorker(worker.id)).toBe(true);

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBeNull();
			expect(row?.workerUserId).toBe(owner.id);
		});
	});

	describe('completeRun', () => {
		it('flips a running row to completed and sets its outcome columns', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });

			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				exitCode: 0,
				timedOut: false,
				durationMs: 9876,
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('completed');
			expect(row?.engine).toBe('claude');
			expect(row?.exitCode).toBe(0);
			expect(row?.timedOut).toBe(false);
			expect(row?.durationMs).toBe(9876);
			expect(row?.completedAt).toBeInstanceOf(Date);
			expect(row?.nextRetryAt).toBeNull();
		});

		it('persists the PR a run produced, and leaves it as-is when a later settle omits it (issue #398)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1b', phase: 'implementation' });

			await completeRun(id, {
				status: 'completed',
				producedPrUrl: 'https://github.com/jkwiecien/runs-repo/pull/7',
			});
			expect((await getRunByIdFromDb(id))?.producedPrUrl).toBe(
				'https://github.com/jkwiecien/runs-repo/pull/7',
			);

			// A settle that reports no produced PR must not blank the recorded one —
			// the "omitted fields are left as-is" contract.
			await completeRun(id, { status: 'completed' });
			expect((await getRunByIdFromDb(id))?.producedPrUrl).toBe(
				'https://github.com/jkwiecien/runs-repo/pull/7',
			);
		});

		// The contract issue #596 rests on: unknown exit metadata is expressed by an
		// *omitted* field, which leaves the column as-is (`exit_code`/`duration_ms` stay
		// NULL) rather than writing the `1 / false / 0` placeholder that used to
		// contradict the `error` the same settle wrote.
		it('leaves the exit columns untouched when a settle reports no exit metadata', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2f', phase: 'implementation' });

			await completeRun(id, {
				status: 'deferred',
				error: 'Implementation agent (claude) exited with code 143 (timed out)',
			});

			const unreported = await getRunByIdFromDb(id);
			expect(unreported?.exitCode).toBeNull();
			expect(unreported?.durationMs).toBeNull();
			// `timed_out` is NOT NULL DEFAULT false, so its "unknown" is the NULL pair above.
			expect(unreported?.timedOut).toBe(false);

			await completeRun(id, {
				status: 'checkpointed',
				exitCode: 143,
				timedOut: true,
				durationMs: 1_806_000,
			});

			const reported = await getRunByIdFromDb(id);
			expect(reported?.exitCode).toBe(143);
			expect(reported?.timedOut).toBe(true);
			expect(reported?.durationMs).toBe(1_806_000);

			// And a later settle that reports none leaves what was recorded alone.
			await completeRun(id, { status: 'failed', error: 'boom' });
			const kept = await getRunByIdFromDb(id);
			expect(kept?.exitCode).toBe(143);
			expect(kept?.timedOut).toBe(true);
			expect(kept?.durationMs).toBe(1_806_000);
		});

		it('records a failed run with its error message', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2', phase: 'planning' });

			await completeRun(id, { status: 'failed', engine: 'claude', exitCode: 1, error: 'boom' });

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('failed');
			expect(row?.error).toBe('boom');
			expect(row?.exitCode).toBe(1);
		});

		it('round-trips a terminal diagnosis without replacing the raw error', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2b', phase: 'implementation' });
			await completeRun(id, {
				status: 'failed',
				error: 'Implementation agent exited with code 1 (stalled)',
				failureDiagnosis: {
					kind: 'provider-stalled-early',
					title: 'Provider stalled early',
					message:
						'The agent provider stalled before meaningful work began; retry later or use another configured provider.',
					recovery: 'Retry later or use another configured provider.',
				},
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.error).toBe('Implementation agent exited with code 1 (stalled)');
			expect(row?.failureDiagnosis).toMatchObject({ kind: 'provider-stalled-early' });
		});

		it('persists a recorded cancellation origin on a failed run (issue #308)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2c', phase: 'review' });
			const cancellation = {
				source: 'dashboard' as const,
				requestedAt: '2026-07-10T12:00:00.000Z',
			};

			await completeRun(id, {
				status: 'failed',
				error: 'Run cancelled after a cancellation request.',
				cancellation,
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.cancellation).toEqual(cancellation);
		});

		it('persists a null cancellation for a marker-only cancellation with no recorded origin', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2d', phase: 'review' });

			await completeRun(id, {
				status: 'failed',
				error: 'Run cancelled after a cancellation request.',
				cancellation: null,
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.cancellation).toBeNull();
		});

		it('leaves cancellation null when omitted (a non-cancellation failure)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '2e', phase: 'review' });

			await completeRun(id, { status: 'failed', error: 'boom' });

			const row = await getRunByIdFromDb(id);
			expect(row?.cancellation).toBeNull();
		});

		it('round-trips reported token usage', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '4', phase: 'implementation' });

			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				exitCode: 0,
				usage: { inputTokens: 1234, outputTokens: 567, cacheReadTokens: 89 },
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.usage).toEqual({ inputTokens: 1234, outputTokens: 567, cacheReadTokens: 89 });
		});

		it('leaves usage null when omitted', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '5', phase: 'implementation' });

			await completeRun(id, { status: 'completed', engine: 'claude', exitCode: 0 });

			const row = await getRunByIdFromDb(id);
			expect(row?.usage).toBeNull();
		});

		it('records a deferred run without treating it as an error', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '3', phase: 'review' });
			const nextRetryAt = new Date('2026-07-10T12:30:00.000Z');

			await completeRun(id, { status: 'deferred', error: 'rate limited', nextRetryAt });

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('deferred');
			expect(row?.completedAt).toBeInstanceOf(Date);
			expect(row?.nextRetryAt).toEqual(nextRetryAt);
		});

		it('persists a completed Review run’s submitted verdict (issue #218)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '3c', phase: 'review' });

			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				exitCode: 0,
				reviewVerdict: 'request-changes',
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('completed');
			expect(row?.reviewVerdict).toBe('request-changes');
		});

		it('leaves reviewVerdict null when the phase submitted none (issue #218)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '3d', phase: 'implementation' });

			await completeRun(id, { status: 'completed', engine: 'claude', exitCode: 0 });

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewVerdict).toBeNull();
		});

		it('persists the safety-cap ordinal and manual-intervention outcome (issue #235)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '3e', phase: 'review' });

			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				exitCode: 0,
				reviewVerdict: 'request-changes',
				reviewOrdinal: 2,
				reviewAutomationOutcome: 'manual-intervention-required',
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewOrdinal).toBe(2);
			expect(row?.reviewAutomationOutcome).toBe('manual-intervention-required');
		});

		it('leaves the safety-cap columns null for a non-terminal verdict', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '3f', phase: 'review' });

			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				exitCode: 0,
				reviewVerdict: 'approve',
				reviewOrdinal: 1,
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewOrdinal).toBe(1);
			expect(row?.reviewAutomationOutcome).toBeNull();
		});

		it('keeps the engine persisted at creation when a deferral omits it (issue #169)', async () => {
			// A run rate-limited before its agent ran defers with no agent result, so
			// `completeRun` omits `engine`. The creation-time engine must survive so the
			// dashboard still shows the CLI for the deferred (retry-pending) run.
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '3b',
				phase: 'review',
				engine: 'claude',
			});

			await completeRun(id, { status: 'deferred', error: 'rate limited' });

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('deferred');
			expect(row?.engine).toBe('claude');
		});
	});

	describe('resetRunToRunning', () => {
		it('flips a deferred run back to running and clears its terminal columns', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9', phase: 'review' });
			await completeRun(id, {
				status: 'deferred',
				engine: 'claude',
				exitCode: 1,
				timedOut: true,
				error: 'rate limited',
				durationMs: 4200,
				nextRetryAt: new Date('2026-07-10T12:30:00.000Z'),
				usage: { inputTokens: 10, outputTokens: 5 },
				failureDiagnosis: {
					kind: 'provider-stalled-early',
					title: 'Provider stalled early',
					message: 'The provider stalled.',
					recovery: 'Retry later.',
				},
			});

			const reset = await resetRunToRunning(id);

			expect(reset).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('running');
			expect(row?.completedAt).toBeNull();
			expect(row?.error).toBeNull();
			expect(row?.nextRetryAt).toBeNull();
			expect(row?.engine).toBeNull();
			expect(row?.exitCode).toBeNull();
			expect(row?.timedOut).toBe(false);
			expect(row?.durationMs).toBeNull();
			expect(row?.usage).toBeNull();
			expect(row?.failureDiagnosis).toBeNull();
		});

		it('leaves the recorded repository alone so a retry keeps the repo it ran against (issue #683)', async () => {
			const id = await createRunRow({
				projectId: PROJECT_ID,
				repository: 'jkwiecien/other-repo',
				taskId: '683-retry',
				phase: 'implementation',
			});
			await completeRun(id, { status: 'failed', engine: 'claude', error: 'boom' });

			await resetRunToRunning(id);

			expect((await getRunByIdFromDb(id))?.repository).toBe('jkwiecien/other-repo');
		});

		it('clears a prior Review verdict so a re-running row shows no stale verdict (issue #218)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9c', phase: 'review' });
			await completeRun(id, { status: 'completed', engine: 'claude', reviewVerdict: 'approve' });

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('running');
			expect(row?.reviewVerdict).toBeNull();
		});

		it('clears a prior safety-cap ordinal/outcome alongside the verdict (issue #235)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9d', phase: 'review' });
			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				reviewVerdict: 'request-changes',
				reviewOrdinal: 2,
				reviewAutomationOutcome: 'manual-intervention-required',
			});

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewOrdinal).toBeNull();
			expect(row?.reviewAutomationOutcome).toBeNull();
		});

		it('clears a prior merge-automation outcome so a re-run starts a fresh generation (issue #278)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9e', phase: 'review' });
			await completeRun(id, { status: 'completed', engine: 'claude', reviewVerdict: 'approve' });
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'pending checks',
				attempt: 0,
				approvedHeadSha: 'sha-old',
			});

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeOutcome).toBeNull();
			expect(row?.reviewMergeMessage).toBeNull();
			expect(row?.reviewMergeAttempt).toBeNull();
			expect(row?.reviewMergeApprovedHeadSha).toBeNull();
		});

		it('clears a prior superseded-approval stamp so a re-run review is not shown superseded (issue #1080)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9e1', phase: 'review' });
			await completeRun(id, { status: 'completed', engine: 'claude', reviewVerdict: 'approve' });
			await markReviewRunSuperseded(id);

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.reviewSupersededAt).toBeNull();
		});

		it('clears a prior cancellation origin so a retried run never shows a stale one (issue #308)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9f', phase: 'review' });
			await completeRun(id, {
				status: 'failed',
				error: 'Run cancelled after a cancellation request.',
				cancellation: { source: 'dashboard', requestedAt: '2026-07-10T12:00:00.000Z' },
			});

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.cancellation).toBeNull();
		});

		it('re-binds the worker and its owning user for the fresh attempt (issue #398)', async () => {
			const first = await seedWorker('attributed-reset-a');
			const second = await seedWorker('attributed-reset-b');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '9g',
				phase: 'implementation',
				workerId: first.worker.id,
				workerUserId: first.owner.id,
			});
			await completeRun(id, { status: 'failed', error: 'boom' });

			// A retry can land on a different worker, so the user is re-bound with it.
			await resetRunToRunning(
				id,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				second.worker.id,
				11,
				second.owner.id,
			);

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBe(second.worker.id);
			expect(row?.workerUserId).toBe(second.owner.id);
			expect(row?.workerFencingToken).toBe(11);
		});

		it('clears the worker binding when a retry resolves no worker (issue #398)', async () => {
			const { worker, owner } = await seedWorker('attributed-reset-local');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '9h',
				phase: 'implementation',
				workerId: worker.id,
				workerUserId: owner.id,
				workerFencingToken: 7,
			});
			await completeRun(id, { status: 'failed', error: 'boom' });

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBeNull();
			expect(row?.workerUserId).toBeNull();
			expect(row?.workerFencingToken).toBeNull();
		});

		it('keeps a produced PR url across a retry (issue #398)', async () => {
			// Unlike the review columns, the produced PR is a real external artifact
			// that outlives the attempt: a resumed Implementation retry re-reports the
			// same URL, so keeping it can never show something false, whereas clearing
			// would erase the record of a PR that exists.
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9i', phase: 'implementation' });
			await completeRun(id, {
				status: 'deferred',
				producedPrUrl: 'https://github.com/jkwiecien/runs-repo/pull/7',
			});

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('running');
			expect(row?.producedPrUrl).toBe('https://github.com/jkwiecien/runs-repo/pull/7');
		});

		it('records the effective engine for the fresh attempt when one is passed', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '9b', phase: 'review' });
			await completeRun(id, { status: 'failed', engine: 'claude', error: 'boom' });

			// The worker resolves and threads the effective CLI on reset (issue #169), so
			// the row shows it while running rather than clearing to null until completion.
			await resetRunToRunning(id, undefined, undefined, undefined, undefined, undefined, 'codex');

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('running');
			expect(row?.engine).toBe('codex');
		});

		it('returns false when no row matches the id (pruned between defer and retry)', async () => {
			expect(await resetRunToRunning('00000000-0000-0000-0000-000000000000')).toBe(false);
		});

		it('atomically claims a failed row from its expected status', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '10', phase: 'review' });
			await completeRun(id, { status: 'failed', error: 'boom' });

			expect(await resetRunToRunning(id, undefined, 'failed')).toBe(true);
			expect((await getRunByIdFromDb(id))?.status).toBe('running');
		});

		it('returns false without changing a row that no longer has the expected status', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '11', phase: 'review' });

			expect(await resetRunToRunning(id, undefined, 'failed')).toBe(false);
			expect((await getRunByIdFromDb(id))?.status).toBe('running');
		});

		it('bumps startedAt to the current attempt so a stale-row sweep measures it fresh', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '12', phase: 'review' });
			await completeRun(id, { status: 'failed', error: 'boom' });
			const backdated = new Date(Date.now() - 3 * 60 * 60 * 1000);
			await getDb().update(runs).set({ startedAt: backdated }).where(eq(runs.id, id));

			await resetRunToRunning(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.startedAt.getTime()).toBeGreaterThan(backdated.getTime());
		});
	});

	describe('cancelDeferredRunInDb', () => {
		it('fails the row and persists the recorded cancellation origin (issue #308)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20a', phase: 'implementation' });
			await completeRun(id, {
				status: 'deferred',
				error: 'rate limited',
				nextRetryAt: new Date('2026-07-10T12:30:00.000Z'),
			});
			const cancellation = {
				source: 'dashboard' as const,
				requestedAt: '2026-07-10T12:31:00.000Z',
			};

			const result = await cancelDeferredRunInDb(
				id,
				'Run cancelled after a cancellation request.',
				cancellation,
			);

			expect(result.success).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('failed');
			expect(row?.error).toBe('Run cancelled after a cancellation request.');
			expect(row?.nextRetryAt).toBeNull();
			expect(row?.cancellation).toEqual(cancellation);
		});

		it('returns false without changing a row that is no longer deferred', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20b', phase: 'implementation' });

			const result = await cancelDeferredRunInDb(
				id,
				'Run cancelled after a cancellation request.',
				{
					source: 'dashboard',
					requestedAt: '2026-07-10T12:31:00.000Z',
				},
			);

			expect(result).toEqual({ success: false, dispatch: null, preservedSession: null });
			expect((await getRunByIdFromDb(id))?.status).toBe('running');
		});

		it('reports the preserved session and recovery record for a resumable deferral (issue #361)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20c', phase: 'implementation' });
			await completeRun(id, {
				status: 'deferred',
				error: 'rate limited',
				nextRetryAt: new Date('2026-07-10T12:30:00.000Z'),
				agentSessionId: id,
			});

			const result = await cancelDeferredRunInDb(
				id,
				'Run cancelled after a cancellation request.',
				{
					source: 'dashboard',
					requestedAt: '2026-07-10T12:31:00.000Z',
				},
			);

			expect(result.success).toBe(true);
			expect(result.preservedSession).toBe(id);
			const row = await getRunByIdFromDb(id);
			expect(row?.agentSessionId).toBe(id);
			expect(row?.recovery).toEqual({ state: 'preserved', agentSessionId: id });
		});

		it('reports no preserved session and a null recovery record when the deferral had none (issue #361)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20d', phase: 'implementation' });
			await completeRun(id, {
				status: 'deferred',
				error: 'worktree exists',
				nextRetryAt: new Date('2026-07-10T12:30:00.000Z'),
				agentSessionId: null,
			});

			const result = await cancelDeferredRunInDb(
				id,
				'Run cancelled after a cancellation request.',
				{
					source: 'dashboard',
					requestedAt: '2026-07-10T12:31:00.000Z',
				},
			);

			expect(result.success).toBe(true);
			expect(result.preservedSession).toBeNull();
			const row = await getRunByIdFromDb(id);
			expect(row?.agentSessionId).toBeNull();
			expect(row?.recovery).toBeNull();
		});
	});

	describe('recordRunCleanupBlocked (issue #361)', () => {
		it('records a blocked recovery reason without reopening the cancelled dispatch', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20e', phase: 'implementation' });
			await completeRun(id, {
				status: 'failed',
				error: 'Run cancelled after a cancellation request.',
				agentSessionId: null,
			});

			await recordRunCleanupBlocked(id, 'dirty');

			const row = await getRunByIdFromDb(id);
			// The terminal state and cleared retry columns are untouched — only recovery.
			expect(row?.status).toBe('failed');
			expect(row?.recovery).toEqual({ state: 'blocked', blockedReason: 'dirty' });
			expect(row?.agentSessionId).toBeNull();
		});
	});

	// Issue #567. The pin is three hand-written SQL expressions on a free-form jsonb
	// column, so it is pinned against a real Postgres rather than reasoned about: the
	// sticky-key merge is what makes the pin survive the wholesale recovery rewrites
	// that every settle and every re-bind perform, and losing it silently re-opens the
	// defect (a continuation dispatched to a machine that does not hold its work).
	describe('preserved-checkout pin (issue #567)', () => {
		/** A deferred run bound to `worker`, with its preserved machine recorded. */
		async function pinnedRun(taskId: string, workerId: string, ownerUserId: string) {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId,
				phase: 'implementation',
				workerId,
				workerUserId: ownerUserId,
			});
			await completeRun(id, { status: 'deferred', error: 'rate limited', agentSessionId: id });
			await recordRunPreservedWorker(id);
			return id;
		}

		it('records the machine from the attempt’s own worker at settle', async () => {
			const { worker, owner } = await seedWorker('pin-a');
			const id = await pinnedRun('567a', worker.id, owner.id);

			const row = await getRunByIdFromDb(id);
			expect(row?.recovery?.preservedWorkerId).toBe(worker.id);
		});

		it('records nothing for a run with no worker — there is no other machine to pin', async () => {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '567b',
				phase: 'implementation',
			});
			await completeRun(id, { status: 'deferred', error: 'rate limited' });

			await recordRunPreservedWorker(id);

			expect((await getRunByIdFromDb(id))?.recovery).toBeNull();
		});

		it('carries the machine onto the recovery record a re-bind writes', async () => {
			// The exact overwrite that made the location unrecoverable: `worker_id` is
			// replaced with the continuation's worker while `recovery` is rewritten whole.
			const { worker, owner } = await seedWorker('pin-c');
			const other = await seedWorker('pin-c-other');
			const id = await pinnedRun('567c', worker.id, owner.id);

			await resetRunToRunning(
				id,
				undefined,
				'deferred',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ state: 'recovered', agentSessionId: null },
				other.worker.id,
				1,
				other.owner.id,
			);

			const row = await getRunByIdFromDb(id);
			expect(row?.workerId).toBe(other.worker.id);
			expect(row?.recovery).toEqual({ state: 'recovered', preservedWorkerId: worker.id });
		});

		it('drops the machine when a fresh, non-recovery attempt gives the checkout up', async () => {
			const { worker, owner } = await seedWorker('pin-d');
			const id = await pinnedRun('567d', worker.id, owner.id);

			await resetRunToRunning(
				id,
				undefined,
				'deferred',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				null,
				worker.id,
				1,
				owner.id,
			);

			expect((await getRunByIdFromDb(id))?.recovery).toBeNull();
		});

		it('keeps the machine through a cancellation that preserves the session', async () => {
			// Terminate-then-Resume: the checkout survives on the pinned machine, the
			// operator's next action is a resume, and it must still be pinned.
			const { worker, owner } = await seedWorker('pin-e');
			const id = await pinnedRun('567e', worker.id, owner.id);

			const result = await cancelDeferredRunInDb(id, 'terminated', {
				source: 'dashboard',
				requestedAt: new Date().toISOString(),
			});

			expect(result.success).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.recovery?.state).toBe('preserved');
			expect(row?.recovery?.preservedWorkerId).toBe(worker.id);
		});

		it('keeps the machine through a blocked cleanup — the checkout is still on it', async () => {
			const { worker, owner } = await seedWorker('pin-f');
			const id = await pinnedRun('567f', worker.id, owner.id);

			await recordRunCleanupBlocked(id, 'dirty');

			const row = await getRunByIdFromDb(id);
			expect(row?.recovery).toEqual({
				state: 'blocked',
				blockedReason: 'dirty',
				preservedWorkerId: worker.id,
			});
		});

		// Issue #952: the federated settle for a refused adoption. The worker now reports
		// the recovery gate's refusal on its terminal frame and the control plane rebuilds
		// a `BlockedRecoveryError` from it, so `finalizeFailedRun` writes this record
		// instead of the `recovery: null` that erased the pin — a refused adoption never
		// gave the checkout up, and it is still on disk on the machine that wrote it.
		it('keeps the machine through a terminal failure that refused to adopt the checkout', async () => {
			const { worker, owner } = await seedWorker('pin-h');
			const id = await pinnedRun('952a', worker.id, owner.id);

			await completeRun(id, {
				status: 'failed',
				error: 'Checkpoint no longer matches the working tree',
				recovery: { state: 'blocked', blockedReason: 'checkpoint-divergent' },
			});

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('failed');
			// The non-null write is the whole point: the sticky merge carries the machine
			// onto it, so "Retry now" on this row is still pinned to the holder.
			expect(row?.recovery).toEqual({
				state: 'blocked',
				blockedReason: 'checkpoint-divergent',
				preservedWorkerId: worker.id,
			});
		});

		it('still has a pin to convert into an abandonment after a refused adoption', async () => {
			// The provenance lost for run `06e71e23-2508-4aef-9e0d-61e133c11833` (task
			// 131): with the pin already erased, "Reset & restart" had no machine left to
			// record as abandoned.
			const { worker, owner } = await seedWorker('pin-i');
			const id = await pinnedRun('952b', worker.id, owner.id);
			await completeRun(id, {
				status: 'failed',
				error: 'Checkout has uncommitted changes',
				recovery: { state: 'blocked', blockedReason: 'dirty' },
			});

			await clearRunRecovery(id);

			expect((await getRunByIdFromDb(id))?.recovery).toEqual({ abandonedWorkerId: worker.id });
		});

		it('turns the pin into an abandonment on "Reset & restart", and keeps it thereafter', async () => {
			const { worker, owner } = await seedWorker('pin-g');
			const id = await pinnedRun('567g', worker.id, owner.id);

			await clearRunRecovery(id);
			expect((await getRunByIdFromDb(id))?.recovery).toEqual({
				abandonedWorkerId: worker.id,
			});

			// The restarted attempt writes no recovery at all; the record that this run
			// started over rather than continuing must survive it.
			await resetRunToRunning(
				id,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				null,
				worker.id,
				1,
				owner.id,
			);

			expect((await getRunByIdFromDb(id))?.recovery).toEqual({ abandonedWorkerId: worker.id });
		});

		// Issue #1197: a failed Implementation settle writes `recovery: null`, which drops
		// any pin, yet the task branch it provisioned is still only on its own machine.
		describe('the provisioned-branch holder (issue #1197)', () => {
			const BRANCH_PAYLOAD = createMockPmWebhookJob({
				resumePmPhase: 'implementation',
				implementationBranchProvisioned: true,
			});

			async function failedRun(taskId: string, workerId: string | undefined, jobPayload: SwarmJob) {
				const id = await createRun({
					projectId: PROJECT_ID,
					taskId,
					phase: 'implementation',
					workerId,
					jobPayload,
				});
				await completeRun(id, { status: 'failed', error: 'agent crashed', recovery: null });
				return id;
			}

			it('records the failed attempt’s worker when the stored payload provisioned the branch', async () => {
				const { worker } = await seedWorker('branch-a');
				const id = await failedRun('1197a', worker.id, BRANCH_PAYLOAD);

				await recordRunBranchHolder(id);

				expect((await getRunByIdFromDb(id))?.recovery).toEqual({ preservedWorkerId: worker.id });
			});

			it('records nothing when the stored payload provisioned no branch', async () => {
				const { worker } = await seedWorker('branch-b');
				const id = await failedRun(
					'1197b',
					worker.id,
					createMockPmWebhookJob({ resumePmPhase: 'implementation' }),
				);

				await recordRunBranchHolder(id);

				expect((await getRunByIdFromDb(id))?.recovery).toBeNull();
			});

			it('records nothing for a run with no worker', async () => {
				const id = await failedRun('1197c', undefined, BRANCH_PAYLOAD);

				await recordRunBranchHolder(id);

				expect((await getRunByIdFromDb(id))?.recovery).toBeNull();
			});

			it('keeps the holder through the retry’s recovered re-bind', async () => {
				const { worker, owner } = await seedWorker('branch-d');
				const id = await failedRun('1197d', worker.id, BRANCH_PAYLOAD);
				await recordRunBranchHolder(id);

				await resetRunToRunning(
					id,
					undefined,
					'failed',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ state: 'recovered', agentSessionId: null },
					undefined,
					undefined,
					owner.id,
				);

				expect((await getRunByIdFromDb(id))?.recovery).toEqual({
					state: 'recovered',
					preservedWorkerId: worker.id,
				});
			});
		});
	});

	// Issue #1018. Same reasoning as the pin above, and the same risk: three
	// hand-written jsonb expressions whose whole job is to survive the wholesale
	// recovery rewrites every settle performs. Losing the list silently re-opens the
	// defect — every retry back to the one clone that could not serve the commit.
	describe('commit-unavailable machines (issue #1018)', () => {
		it('records the attempt’s own machine, and survives the settle that follows it', async () => {
			const { worker, owner } = await seedWorker('commit-a');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1018a',
				phase: 'review',
				workerId: worker.id,
				workerUserId: owner.id,
			});

			await recordRunCommitUnavailableWorker(id);
			// The deferral's own recovery write lands right after, and a later fresh
			// attempt writes `null` — neither may erase the list.
			await completeRun(id, { status: 'deferred', error: 'commit not in this clone' });

			expect(await listRunPassedOverWorkerIds(id)).toEqual([worker.id]);
		});

		it('appends a second machine and never duplicates the first', async () => {
			const first = await seedWorker('commit-b');
			const second = await seedWorker('commit-b-two');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1018b',
				phase: 'review',
				workerId: first.worker.id,
				workerUserId: first.owner.id,
			});

			await recordRunCommitUnavailableWorker(id);
			// A repeat observation from the same machine must not grow the array.
			await recordRunCommitUnavailableWorker(id);
			// The retry re-binds the run to the next machine, which then fails too.
			await resetRunToRunning(
				id,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				null,
				second.worker.id,
				1,
				second.owner.id,
			);
			await recordRunCommitUnavailableWorker(id);

			expect(await listRunPassedOverWorkerIds(id)).toEqual([first.worker.id, second.worker.id]);
		});

		it('records nothing for a run with no worker — there is nowhere else to send it', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1018c', phase: 'review' });

			await recordRunCommitUnavailableWorker(id);

			expect((await getRunByIdFromDb(id))?.recovery).toBeNull();
			expect(await listRunPassedOverWorkerIds(id)).toEqual([]);
		});

		it('is forgiven by "Reset & restart", the one gesture that clears it', async () => {
			const { worker, owner } = await seedWorker('commit-d');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1018d',
				phase: 'review',
				workerId: worker.id,
				workerUserId: owner.id,
			});
			await recordRunCommitUnavailableWorker(id);

			await clearRunRecovery(id);

			expect(await listRunPassedOverWorkerIds(id)).toEqual([]);
		});
	});

	// Issue #1075. The second passed-over list, written by the same jsonb append and
	// carried across the same wholesale recovery rewrites.
	describe('transport-lost machines (issue #1075)', () => {
		it('records the attempt’s own machine, and survives a deferral and a null write', async () => {
			const { worker, owner } = await seedWorker('transport-a');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1075a',
				phase: 'planning',
				workerId: worker.id,
				workerUserId: owner.id,
			});

			await recordRunTransportLostWorker(id);
			await recordRunTransportLostWorker(id);
			await completeRun(id, { status: 'deferred', error: 'transport lost' });
			await completeRun(id, { status: 'completed', recovery: null });

			expect((await getRunByIdFromDb(id))?.recovery?.transportLostWorkerIds).toEqual([worker.id]);
			expect(await listRunPassedOverWorkerIds(id)).toEqual([worker.id]);
		});

		it('is read together with the commit-unavailable list, de-duplicated', async () => {
			const first = await seedWorker('transport-b');
			const second = await seedWorker('transport-b-two');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1075b',
				phase: 'review',
				workerId: first.worker.id,
				workerUserId: first.owner.id,
			});
			await recordRunCommitUnavailableWorker(id);
			await recordRunTransportLostWorker(id);
			await resetRunToRunning(
				id,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				null,
				second.worker.id,
				1,
				second.owner.id,
			);
			await recordRunTransportLostWorker(id);

			expect(await listRunPassedOverWorkerIds(id)).toEqual([first.worker.id, second.worker.id]);
		});

		it('is forgiven by "Reset & restart"', async () => {
			const { worker, owner } = await seedWorker('transport-c');
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '1075c',
				phase: 'review',
				workerId: worker.id,
				workerUserId: owner.id,
			});
			await recordRunTransportLostWorker(id);

			await clearRunRecovery(id);

			expect(await listRunPassedOverWorkerIds(id)).toEqual([]);
		});
	});

	describe('reset & restart support (issue #424)', () => {
		it('clears the recovery record and the captured session id', async () => {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '424a',
				phase: 'implementation',
			});
			await completeRun(id, { status: 'failed', error: 'wedged', agentSessionId: id });
			await recordRunCleanupBlocked(id, 'live-leased');

			await clearRunRecovery(id);

			const row = await getRunByIdFromDb(id);
			expect(row?.recovery).toBeNull();
			expect(row?.agentSessionId).toBeNull();
			// The terminal state and its reason are untouched.
			expect(row?.status).toBe('failed');
			expect(row?.error).toBe('wedged');
		});

		it('sees a different live run for the task but not the run being reset', async () => {
			const resetting = await createRun({
				projectId: PROJECT_ID,
				taskId: '424b',
				phase: 'implementation',
			});
			// The run being reset is `running` itself — its own lease is the stale marker.
			await expect(hasLiveRunForTask(PROJECT_ID, '424b', resetting)).resolves.toBe(false);

			const other = await createRun({
				projectId: PROJECT_ID,
				taskId: '424b',
				phase: 'review',
			});
			await expect(hasLiveRunForTask(PROJECT_ID, '424b', resetting)).resolves.toBe(true);

			// A settled run no longer owns the checkout.
			await completeRun(other, { status: 'completed' });
			await expect(hasLiveRunForTask(PROJECT_ID, '424b', resetting)).resolves.toBe(false);
		});

		it('ignores live runs for other tasks', async () => {
			const resetting = await createRun({
				projectId: PROJECT_ID,
				taskId: '424c',
				phase: 'implementation',
			});
			await createRun({ projectId: PROJECT_ID, taskId: '424d', phase: 'implementation' });

			await expect(hasLiveRunForTask(PROJECT_ID, '424c', resetting)).resolves.toBe(false);
		});
	});

	// The guard `projects.delete` refuses on (issue #854), which is why the count has
	// to be the project's alone and has to fall back to zero once its runs settle.
	describe('countRunningRunsForProject (issue #854)', () => {
		it('counts only this project’s runs that are still running', async () => {
			await seedProject({ id: 'proj-854-other', repo: 'jkwiecien/other-854-repo' });

			await expect(countRunningRunsForProject(PROJECT_ID)).resolves.toBe(0);

			const first = await createRun({
				projectId: PROJECT_ID,
				taskId: '854a',
				phase: 'implementation',
			});
			await createRun({ projectId: PROJECT_ID, taskId: '854b', phase: 'review' });
			await createRunRow({
				projectId: 'proj-854-other',
				repository: 'jkwiecien/other-854-repo',
				taskId: '854c',
				phase: 'implementation',
			});

			await expect(countRunningRunsForProject(PROJECT_ID)).resolves.toBe(2);
			await expect(countRunningRunsForProject('proj-854-other')).resolves.toBe(1);

			// A settled run is not in flight, whichever way it settled.
			await completeRun(first, { status: 'completed' });
			await expect(countRunningRunsForProject(PROJECT_ID)).resolves.toBe(1);
		});

		it('reports nothing in flight for a project with no runs at all', async () => {
			await seedProject({ id: 'proj-854-empty', repo: 'jkwiecien/empty-854-repo' });

			await expect(countRunningRunsForProject('proj-854-empty')).resolves.toBe(0);
		});
	});

	describe('markRunUserTerminated', () => {
		it('flips a deferred row to failed with the reason and clears retry columns', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '20', phase: 'implementation' });
			await completeRun(id, {
				status: 'deferred',
				error: 'rate limited',
				nextRetryAt: new Date('2026-07-10T12:30:00.000Z'),
				agentSessionId: id,
			});

			const terminated = await markRunUserTerminated(id, 'Run terminated by user', 'deferred');

			expect(terminated).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('failed');
			expect(row?.error).toBe('Run terminated by user');
			expect(row?.nextRetryAt).toBeNull();
			expect(row?.agentSessionId).toBeNull();
			expect(row?.failureDiagnosis).toMatchObject({ kind: 'user-terminated' });
			expect(row?.completedAt).toBeInstanceOf(Date);
		});

		it('is a conditional claim: returns false when the row is no longer deferred', async () => {
			// A concurrent pickup flipped it to running — the conditional must not
			// clobber the in-flight run.
			const id = await createRun({ projectId: PROJECT_ID, taskId: '21', phase: 'review' });

			expect(await markRunUserTerminated(id, 'Run terminated by user', 'deferred')).toBe(false);
			expect((await getRunByIdFromDb(id))?.status).toBe('running');
		});

		it('terminates unconditionally when no fromStatus is supplied', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '22', phase: 'review' });

			expect(await markRunUserTerminated(id, 'Run terminated by user')).toBe(true);
			expect((await getRunByIdFromDb(id))?.status).toBe('failed');
		});

		// The merge dispatch that brings a stale head up to date with its base is the
		// one writer that legitimately changes the generation (issue #874), so it
		// names the head it replaces; every write after it belongs to the new head.
		it('accepts the write that advances the approved head onto a base update', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '93', phase: 'review' });
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'waiting on checks',
				attempt: 1,
				approvedHeadSha: 'sha-reviewed',
			});

			const advanced = await updateReviewMergeOutcome(id, {
				status: 'stale-base',
				message: 'brought the head up to date: sha-reviewed → sha-updated',
				attempt: 2,
				approvedHeadSha: 'sha-updated',
				advancedFrom: 'sha-reviewed',
			});
			const afterAdvance = await updateReviewMergeOutcome(id, {
				status: 'merged',
				message: 'merged the re-verified head',
				attempt: 0,
				approvedHeadSha: 'sha-updated',
			});

			expect(advanced).toBe(true);
			expect(afterAdvance).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeOutcome).toBe('merged');
			expect(row?.reviewMergeApprovedHeadSha).toBe('sha-updated');
		});

		it('still rejects an unrelated generation that names the wrong replaced head', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '94', phase: 'review' });
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'current generation',
				attempt: 0,
				approvedHeadSha: 'sha-current',
			});

			const stale = await updateReviewMergeOutcome(id, {
				status: 'stale-base',
				message: 'an advance from a head this row never carried',
				attempt: 0,
				approvedHeadSha: 'sha-other-new',
				advancedFrom: 'sha-other-old',
			});

			expect(stale).toBe(false);
			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeMessage).toBe('current generation');
		});

		it('returns false for an unknown run id', async () => {
			expect(await markRunUserTerminated('00000000-0000-0000-0000-000000000000', 'x')).toBe(false);
		});
	});

	// Issue #1451 — what a card moved to Backlog terminates.
	describe('listRunningBoardDrivenRunsForTask', () => {
		async function seedRun(values: {
			phase: string;
			status?: string;
			taskId?: string;
			repository?: string;
		}): Promise<string> {
			const [row] = await getDb()
				.insert(runs)
				.values({
					projectId: PROJECT_ID,
					repository: values.repository ?? REPO,
					taskId: values.taskId ?? '1451',
					phase: values.phase,
					status: values.status ?? 'running',
				})
				.returning({ id: runs.id });
			return row.id;
		}

		it('returns only running Planning/Implementation runs of the exact project, repository and task', async () => {
			const planning = await seedRun({ phase: 'planning' });
			const implementation = await seedRun({ phase: 'implementation' });
			// SCM-driven phases on the same task are never board-terminable.
			await seedRun({ phase: 'review' });
			await seedRun({ phase: 'respond-to-review' });
			await seedRun({ phase: 'respond-to-ci' });
			await seedRun({ phase: 'resolve-conflicts' });
			// Not running.
			await seedRun({ phase: 'implementation', status: 'completed' });
			await seedRun({ phase: 'implementation', status: 'failed' });
			await seedRun({ phase: 'planning', status: 'deferred' });
			// Another task, and the same-numbered task in another repository.
			await seedRun({ phase: 'implementation', taskId: '1452' });
			await seedRun({ phase: 'implementation', repository: OTHER_REPO });

			const found = await listRunningBoardDrivenRunsForTask(PROJECT_ID, REPO, '1451');

			expect(found.map((run) => run.id).sort()).toEqual([planning, implementation].sort());
			expect(found.find((run) => run.id === planning)?.phase).toBe('planning');
		});

		it('returns nothing when no board-driven phase is running', async () => {
			await seedRun({ phase: 'review' });

			await expect(listRunningBoardDrivenRunsForTask(PROJECT_ID, REPO, '1451')).resolves.toEqual(
				[],
			);
		});
	});

	describe('getLatestRunForTask', () => {
		it('returns only the newest row matching project, task, and phase', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			const older = await createRun({ projectId: PROJECT_ID, taskId: '42', phase: 'review' });
			const newest = await createRun({ projectId: PROJECT_ID, taskId: '42', phase: 'review' });
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-01-01') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-02-01') })
				.where(eq(runs.id, newest));
			await createRun({ projectId: PROJECT_ID, taskId: '42', phase: 'planning' });
			await createRun({ projectId: PROJECT_ID, taskId: 'other', phase: 'review' });
			await createRun({ projectId: 'proj-other', taskId: '42', phase: 'review' });

			expect((await getLatestRunForTask(PROJECT_ID, REPO, '42', 'review'))?.id).toBe(newest);
			expect(await getLatestRunForTask(PROJECT_ID, REPO, 'missing', 'review')).toBeUndefined();
		});

		// Issue numbers are per repository, so two repositories of one project share task
		// ids; reusing the other repository's row handed one task the other's identity.
		it("never returns another repository's row for the same project, task and phase (issue #1108)", async () => {
			const other = await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: '131',
				phase: 'implementation',
			});
			await completeRun(other, { status: 'failed', error: 'boom' });

			expect(await getLatestRunForTask(PROJECT_ID, REPO, '131', 'implementation')).toBeUndefined();

			// A newer row from the other repository must not mask this repository's own.
			const own = await createRun({
				projectId: PROJECT_ID,
				taskId: '131',
				phase: 'implementation',
			});
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-01-01') })
				.where(eq(runs.id, own));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-02-01') })
				.where(eq(runs.id, other));

			expect((await getLatestRunForTask(PROJECT_ID, REPO, '131', 'implementation'))?.id).toBe(own);
			expect((await getLatestRunForTask(PROJECT_ID, OTHER_REPO, '131', 'implementation'))?.id).toBe(
				other,
			);
		});
	});

	// The durable PR→card link a PR-driven phase resolves its board report through
	// (issue #498) — board-driven runs write it, the respond phase reads it back.
	describe('findBoardItemIdForTask', () => {
		it('returns the most recent card recorded for the task, ignoring cardless rows', async () => {
			await seedProject({ id: 'proj-card-other', repo: 'jkwiecien/card-other' });
			const older = await createRun({
				projectId: PROJECT_ID,
				taskId: '77',
				phase: 'planning',
				workItemId: 'ITEM_OLD',
			});
			const newest = await createRun({
				projectId: PROJECT_ID,
				taskId: '77',
				phase: 'implementation',
				workItemId: 'ITEM_NEW',
			});
			// A PR-driven row for the same task carries no card — it must not shadow
			// the board-driven rows just because it is newer.
			const cardless = await createRun({ projectId: PROJECT_ID, taskId: '77', phase: 'review' });
			// Same task id, different project — never crosses over.
			await createRun({
				projectId: 'proj-card-other',
				taskId: '77',
				phase: 'implementation',
				workItemId: 'ITEM_WRONG_PROJECT',
			});
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-01-01') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-02-01') })
				.where(eq(runs.id, newest));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-03-01') })
				.where(eq(runs.id, cardless));

			expect(await findBoardItemIdForTask(PROJECT_ID, '77')).toBe('ITEM_NEW');
		});

		it('returns undefined when no run for the task ever carried a card', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '78', phase: 'review' });

			expect(await findBoardItemIdForTask(PROJECT_ID, '78')).toBeUndefined();
			expect(await findBoardItemIdForTask(PROJECT_ID, 'never-ran')).toBeUndefined();
		});
	});

	// Issue #1241: the task branch Implementation decided is stored on its run's payload
	// and read back for every later attempt of the same task.
	// Issue #1249: whose stored credential a merge, branch update or check re-run uses.
	describe('findPullRequestProducerWorkerId', () => {
		async function producingRun(
			workerId: string | undefined,
			prUrl: string,
			startedAt: string,
			overrides: { repository?: string; phase?: 'implementation' | 'respond-to-review' } = {},
		): Promise<string> {
			const id = await createRunRow({
				projectId: PROJECT_ID,
				repository: overrides.repository ?? REPO,
				taskId: '42',
				phase: overrides.phase ?? 'implementation',
				...(workerId ? { workerId } : {}),
			});
			await completeRun(id, { status: 'completed', producedPrUrl: prUrl });
			await getDb()
				.update(runs)
				.set({ startedAt: new Date(startedAt) })
				.where(eq(runs.id, id));
			return id;
		}

		it('returns the worker of the newest Implementation run that produced the pull request', async () => {
			const { worker: first } = await seedWorker('pr-producer-first');
			const { worker: retried } = await seedWorker('pr-producer-retried');
			await producingRun(first.id, 'https://github.com/jkwiecien/runs-repo/pull/7', '2026-01-01');
			await producingRun(retried.id, 'https://github.com/jkwiecien/runs-repo/pull/7', '2026-02-01');

			expect(await findPullRequestProducerWorkerId(PROJECT_ID, REPO, '7')).toBe(retried.id);
		});

		it('matches the trailing number of any provider’s URL, and only that number', async () => {
			const { worker } = await seedWorker('pr-producer-azure');
			await producingRun(
				worker.id,
				'https://dev.azure.com/fabrikam/Kuchnia%20Vikinga/_git/web/pullrequest/3472',
				'2026-01-01',
			);

			expect(await findPullRequestProducerWorkerId(PROJECT_ID, REPO, '3472')).toBe(worker.id);
			expect(await findPullRequestProducerWorkerId(PROJECT_ID, REPO, '472')).toBeUndefined();
			expect(await findPullRequestProducerWorkerId(PROJECT_ID, REPO, '%')).toBeUndefined();
		});

		it('ignores another repository, another phase, and a run whose worker was removed', async () => {
			const { worker: other } = await seedWorker('pr-producer-other');
			const { worker: removed } = await seedWorker('pr-producer-removed');
			await producingRun(other.id, 'https://github.com/x/y/pull/9', '2026-01-01', {
				repository: OTHER_REPO,
			});
			await producingRun(other.id, 'https://github.com/x/y/pull/9', '2026-01-02', {
				phase: 'respond-to-review',
			});
			await producingRun(removed.id, 'https://github.com/x/y/pull/9', '2026-01-03');
			expect(await removeWorker(removed.id)).toBe(true);

			expect(await findPullRequestProducerWorkerId(PROJECT_ID, REPO, '9')).toBeUndefined();
		});
	});

	describe('findStoredTaskBranch', () => {
		it('returns the newest Implementation branch stored for this repository task', async () => {
			const older = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-1',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'VT-1/first-name' }),
			});
			const newest = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-1',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'VT-1/second-name' }),
			});
			// A newer row with no stored branch, and the same task in another repository,
			// never shadow it.
			const unnamed = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-1',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob(),
			});
			await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: 'VT-1',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'VT-1/other-repository' }),
			});
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-01-01') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-02-01') })
				.where(eq(runs.id, newest));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-03-01') })
				.where(eq(runs.id, unnamed));

			expect(await findStoredTaskBranch(PROJECT_ID, REPO, 'VT-1')).toBe('VT-1/second-name');
		});

		it('returns undefined when no run of the task stored one', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: 'VT-2', phase: 'implementation' });

			expect(await findStoredTaskBranch(PROJECT_ID, REPO, 'VT-2')).toBeUndefined();
			expect(await findStoredTaskBranch(PROJECT_ID, REPO, 'never-ran')).toBeUndefined();
		});
	});

	// Issue #1247: the reverse read — a pull request's head branch back to its task.
	describe('findTaskIdForStoredTaskBranch', () => {
		it('returns the task of the Implementation run that stored the branch', async () => {
			await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-1538',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'issue-VT-1538' }),
			});

			expect(await findTaskIdForStoredTaskBranch(PROJECT_ID, REPO, 'issue-VT-1538')).toBe(
				'VT-1538',
			);
		});

		it('ignores the branch stored in another repository or by another phase', async () => {
			await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: 'VT-7',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'issue-VT-7' }),
			});
			await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-7',
				phase: 'review',
				jobPayload: createMockPmWebhookJob({ taskBranch: 'issue-VT-7' }),
			});

			expect(await findTaskIdForStoredTaskBranch(PROJECT_ID, REPO, 'issue-VT-7')).toBeUndefined();
			expect(await findTaskIdForStoredTaskBranch(PROJECT_ID, OTHER_REPO, 'issue-VT-7')).toBe(
				'VT-7',
			);
		});

		it('returns undefined for a branch no run stored', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '42', phase: 'implementation' });

			expect(await findTaskIdForStoredTaskBranch(PROJECT_ID, REPO, 'issue-42')).toBeUndefined();
		});
	});

	// Issue #1242: the commit subject is stored and read back exactly like the branch.
	describe('findStoredCommitSubject', () => {
		it('returns the newest Implementation subject stored for this repository task', async () => {
			const older = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-3',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ commitSubject: 'VT-3 First subject' }),
			});
			const newest = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-3',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ commitSubject: 'VT-3 Second subject' }),
			});
			await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: 'VT-3',
				phase: 'implementation',
				jobPayload: createMockPmWebhookJob({ commitSubject: 'VT-3 Other repository' }),
			});
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-01-01') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date('2026-02-01') })
				.where(eq(runs.id, newest));

			expect(await findStoredCommitSubject(PROJECT_ID, REPO, 'VT-3')).toBe('VT-3 Second subject');
			expect(await findStoredCommitSubject(PROJECT_ID, REPO, 'never-ran')).toBeUndefined();
		});
	});

	// Issue #1334: whether a pull request was ever delivered for the task.
	describe('findStoredPullRequestUrl', () => {
		it('returns the newest delivered pull request of this repository task', async () => {
			const older = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-4',
				phase: 'implementation',
			});
			const newest = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-4',
				phase: 'implementation',
			});
			// A newer run that delivered nothing, and the same task in another repository,
			// never shadow it.
			const undelivered = await createRun({
				projectId: PROJECT_ID,
				taskId: 'VT-4',
				phase: 'implementation',
			});
			const otherRepository = await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: 'VT-4',
				phase: 'implementation',
			});
			const set = (id: string, startedAt: string, producedPrUrl?: string) =>
				getDb()
					.update(runs)
					.set({ startedAt: new Date(startedAt), producedPrUrl })
					.where(eq(runs.id, id));
			await set(older, '2026-01-01', 'https://github.com/o/r/pull/1');
			await set(newest, '2026-02-01', 'https://github.com/o/r/pull/2');
			await set(undelivered, '2026-03-01');
			await set(otherRepository, '2026-04-01', 'https://github.com/o/other/pull/3');

			expect(await findStoredPullRequestUrl(PROJECT_ID, REPO, 'VT-4')).toBe(
				'https://github.com/o/r/pull/2',
			);
			expect(await findStoredPullRequestUrl(PROJECT_ID, REPO, 'never-ran')).toBeUndefined();
		});
	});

	describe('getLatestCompletedPlanningScope', () => {
		it('returns only the newest completed, scope-bearing Planning artifact for the same task', async () => {
			const older = await createRun({
				projectId: PROJECT_ID,
				taskId: 'scope-1',
				phase: 'planning',
			});
			const newest = await createRun({
				projectId: PROJECT_ID,
				taskId: 'scope-1',
				phase: 'planning',
			});
			const failed = await createRun({
				projectId: PROJECT_ID,
				taskId: 'scope-1',
				phase: 'planning',
			});
			const noScope = await createRun({
				projectId: PROJECT_ID,
				taskId: 'scope-1',
				phase: 'planning',
			});
			const otherPhase = await createRun({
				projectId: PROJECT_ID,
				taskId: 'scope-1',
				phase: 'implementation',
			});

			await completeRun(older, {
				status: 'completed',
				planningScope: {
					whyOneTask: 'Older scope.',
					independentConcerns: ['older concern'],
					affectedAreas: ['older area'],
					outOfScope: [],
				},
			});
			await completeRun(newest, {
				status: 'completed',
				planningScope: {
					whyOneTask: 'Newest scope.',
					independentConcerns: ['worker change', 'dashboard change'],
					affectedAreas: ['worker', 'dashboard'],
					outOfScope: ['automatic splitting'],
				},
			});
			await completeRun(failed, {
				status: 'failed',
				planningScope: {
					whyOneTask: 'Failed scope.',
					independentConcerns: ['ignored concern'],
					affectedAreas: ['ignored area'],
					outOfScope: [],
				},
			});
			await completeRun(noScope, { status: 'completed' });
			await completeRun(otherPhase, {
				status: 'completed',
				planningScope: {
					whyOneTask: 'Wrong phase.',
					independentConcerns: ['ignored concern'],
					affectedAreas: ['ignored area'],
					outOfScope: [],
				},
			});

			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-01T00:00:00.000Z') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-02T00:00:00.000Z') })
				.where(eq(runs.id, newest));

			expect(await getLatestCompletedPlanningScope(PROJECT_ID, REPO, 'scope-1')).toMatchObject({
				whyOneTask: 'Newest scope.',
				independentConcerns: ['worker change', 'dashboard change'],
			});
			expect(await getLatestCompletedPlanningScope(PROJECT_ID, REPO, 'missing')).toBeUndefined();
		});

		it("never returns another repository's Planning scope for the same task (issue #1108)", async () => {
			const other = await createRun({
				projectId: PROJECT_ID,
				repository: OTHER_REPO,
				taskId: 'scope-2',
				phase: 'planning',
			});
			await completeRun(other, {
				status: 'completed',
				planningScope: {
					whyOneTask: 'Other repository scope.',
					independentConcerns: ['mobile change'],
					affectedAreas: ['mobile'],
					outOfScope: [],
				},
			});

			expect(await getLatestCompletedPlanningScope(PROJECT_ID, REPO, 'scope-2')).toBeUndefined();
			expect(
				await getLatestCompletedPlanningScope(PROJECT_ID, OTHER_REPO, 'scope-2'),
			).toMatchObject({
				whyOneTask: 'Other repository scope.',
			});
		});
	});

	describe('getReviewAbsorbedForPullRequest (issue #959)', () => {
		const absorbed = (reference: string, evidence: string) => [
			{ url: `https://github.com/${REPO}/issues/${reference.slice(1)}`, reference, evidence },
		];

		/** A completed Review run for `prNumber` carrying `reviewAbsorbed`. */
		async function reviewRun(
			prNumber: string,
			entries: { url: string; reference: string; evidence: string }[],
			overrides: {
				repository?: string;
				phase?: 'review' | 'implementation';
				status?: 'completed' | 'failed';
			} = {},
		): Promise<string> {
			const id = await createRun({
				projectId: PROJECT_ID,
				repository: overrides.repository ?? REPO,
				taskId: 'absorbed',
				phase: overrides.phase ?? 'review',
				prNumber,
			});
			await completeRun(id, { status: overrides.status ?? 'completed', reviewAbsorbed: entries });
			return id;
		}

		it('merges the declarations of every completed Review run for the pull request, newest first', async () => {
			// The fold-in that matters is routinely one a `request-changes` pass made:
			// the scoped re-review that follows never restates it.
			const earlier = await reviewRun('42', [
				...absorbed('#947', 'first pass evidence'),
				...absorbed('#948', 'only this pass named it'),
			]);
			const later = await reviewRun('42', absorbed('#947', 'approving pass evidence'));
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-01T00:00:00.000Z') })
				.where(eq(runs.id, earlier));
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-02T00:00:00.000Z') })
				.where(eq(runs.id, later));

			expect(await getReviewAbsorbedForPullRequest(PROJECT_ID, REPO, '42')).toEqual([
				{
					url: `https://github.com/${REPO}/issues/947`,
					reference: '#947',
					evidence: 'approving pass evidence',
				},
				{
					url: `https://github.com/${REPO}/issues/948`,
					reference: '#948',
					evidence: 'only this pass named it',
				},
			]);
		});

		it('ignores non-review, non-completed, other-PR and other-repository rows', async () => {
			await reviewRun('42', absorbed('#947', 'wrong phase'), { phase: 'implementation' });
			await reviewRun('42', absorbed('#947', 'not completed'), { status: 'failed' });
			await reviewRun('43', absorbed('#947', 'another pull request'));
			await reviewRun('42', absorbed('#947', 'another repository'), {
				repository: 'jkwiecien/other-repo',
			});

			expect(await getReviewAbsorbedForPullRequest(PROJECT_ID, REPO, '42')).toEqual([]);
		});

		it('is empty for a pull request whose reviews declared nothing', async () => {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: 'absorbed',
				phase: 'review',
				prNumber: '44',
			});
			await completeRun(id, { status: 'completed' });

			expect(await getReviewAbsorbedForPullRequest(PROJECT_ID, REPO, '44')).toEqual([]);
		});
	});

	describe('getCompletedReviewRunForOrdinal (issue #1379)', () => {
		/** A completed (or failed) Review run of `prNumber` holding slot `ordinal`. */
		async function reviewRun(
			prNumber: string,
			ordinal: number,
			overrides: {
				repository?: string;
				status?: 'completed' | 'failed';
				completedAt?: string;
			} = {},
		): Promise<string> {
			const id = await createRun({
				projectId: PROJECT_ID,
				repository: overrides.repository ?? REPO,
				taskId: 'capped',
				phase: 'review',
				prNumber,
			});
			await completeRun(id, {
				status: overrides.status ?? 'completed',
				reviewVerdict: 'approve',
				reviewOrdinal: ordinal,
			});
			if (overrides.completedAt) {
				await getDb()
					.update(runs)
					.set({ completedAt: new Date(overrides.completedAt) })
					.where(eq(runs.id, id));
			}
			return id;
		}

		it('returns the newest completed Review run holding the ordinal', async () => {
			// A superseded slot and the replacement that reused its ordinal both have a run.
			await reviewRun('42', 1, { completedAt: '2026-01-01T00:00:00.000Z' });
			const replacement = await reviewRun('42', 1, { completedAt: '2026-01-02T00:00:00.000Z' });

			expect((await getCompletedReviewRunForOrdinal(PROJECT_ID, REPO, '42', 1))?.id).toBe(
				replacement,
			);
		});

		it('ignores other ordinals, non-completed, other-PR and other-repository rows', async () => {
			await reviewRun('42', 2);
			await reviewRun('42', 1, { status: 'failed' });
			await reviewRun('43', 1);
			await reviewRun('42', 1, { repository: OTHER_REPO });

			expect(await getCompletedReviewRunForOrdinal(PROJECT_ID, REPO, '42', 1)).toBeUndefined();
		});
	});

	describe('findCiDiagnosisForHead (issue #1488)', () => {
		const diagnosis = (headSha: string, summary = 'The base branch is red.') => ({
			headSha,
			cause: 'base-branch' as const,
			summary,
			failingTests: ['tests/unit/a.test.ts'],
		});

		/** A settled Respond-to-CI (or other-phase) run of `prNumber` recording `ciDiagnosis`. */
		async function ciRun(
			prNumber: string,
			ciDiagnosis: ReturnType<typeof diagnosis>,
			overrides: {
				repository?: string;
				phase?: 'respond-to-ci' | 'review';
				status?: 'completed' | 'failed';
				completedAt?: string;
			} = {},
		): Promise<string> {
			const id = await createRun({
				projectId: PROJECT_ID,
				repository: overrides.repository ?? REPO,
				taskId: `${prNumber}-ci`,
				phase: overrides.phase ?? 'respond-to-ci',
				prNumber,
			});
			await completeRun(id, { status: overrides.status ?? 'completed', ciDiagnosis });
			if (overrides.completedAt) {
				await getDb()
					.update(runs)
					.set({ completedAt: new Date(overrides.completedAt) })
					.where(eq(runs.id, id));
			}
			return id;
		}

		it("returns the newest completed Respond-to-CI run's diagnosis for the head", async () => {
			await ciRun('42', diagnosis('h1', 'older'), { completedAt: '2026-01-01T00:00:00.000Z' });
			await ciRun('42', diagnosis('h1', 'newer'), { completedAt: '2026-01-02T00:00:00.000Z' });

			expect(await findCiDiagnosisForHead(PROJECT_ID, REPO, '42', 'h1')).toEqual(
				diagnosis('h1', 'newer'),
			);
		});

		it('ignores other heads, pull requests, repositories, phases and non-completed runs', async () => {
			await ciRun('42', diagnosis('h2'));
			await ciRun('43', diagnosis('h1'));
			await ciRun('42', diagnosis('h1'), { repository: OTHER_REPO });
			await ciRun('42', diagnosis('h1'), { phase: 'review' });
			await ciRun('42', diagnosis('h1'), { status: 'failed' });

			expect(await findCiDiagnosisForHead(PROJECT_ID, REPO, '42', 'h1')).toBeUndefined();
		});

		it('is cleared when the run is reset for a retry', async () => {
			const id = await ciRun('42', diagnosis('h1'));
			await resetRunToRunning(id);

			const [row] = await getDb().select().from(runs).where(eq(runs.id, id));
			expect(row?.ciDiagnosis).toBeNull();
		});
	});

	describe('hasCompletedRunForTask', () => {
		it('is true only when a completed row exists for the given project, task, and phase', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			const completed = await createRun({ projectId: PROJECT_ID, taskId: '50', phase: 'planning' });
			await completeRun(completed, { status: 'completed' });
			// Same task/phase, other project — must not count.
			const otherProjectRun = await createRun({
				projectId: 'proj-other',
				taskId: '50',
				phase: 'planning',
			});
			await completeRun(otherProjectRun, { status: 'completed' });
			// Same project/task, other phase — must not count.
			const otherPhaseRun = await createRun({
				projectId: PROJECT_ID,
				taskId: '50',
				phase: 'implementation',
			});
			await completeRun(otherPhaseRun, { status: 'completed' });

			expect(await hasCompletedRunForTask(PROJECT_ID, '50', 'planning')).toBe(true);
			expect(await hasCompletedRunForTask('proj-other', '50', 'planning')).toBe(true);
			expect(await hasCompletedRunForTask(PROJECT_ID, '50', 'implementation')).toBe(true);
			expect(await hasCompletedRunForTask(PROJECT_ID, '51', 'planning')).toBe(false);
		});

		it('is false for a failed Planning run', async () => {
			const failed = await createRun({ projectId: PROJECT_ID, taskId: '51', phase: 'planning' });
			await completeRun(failed, { status: 'failed', error: 'boom' });

			expect(await hasCompletedRunForTask(PROJECT_ID, '51', 'planning')).toBe(false);
		});

		it('is false for a deferred Planning run', async () => {
			const deferred = await createRun({ projectId: PROJECT_ID, taskId: '52', phase: 'planning' });
			await completeRun(deferred, { status: 'deferred', error: 'rate limited' });

			expect(await hasCompletedRunForTask(PROJECT_ID, '52', 'planning')).toBe(false);
		});

		it('is false when no run exists for the task', async () => {
			expect(await hasCompletedRunForTask(PROJECT_ID, 'missing', 'planning')).toBe(false);
		});

		it('is false while the run is still running', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '53', phase: 'planning' });

			expect(await hasCompletedRunForTask(PROJECT_ID, '53', 'planning')).toBe(false);
		});
	});

	describe('hasRunForTask (issue #397)', () => {
		it('is true for a still-running row — the Review trigger ownership gate case', async () => {
			// Implementation opens its PR from inside its own running process, so the
			// gate must see the row before it settles.
			await createRun({ projectId: PROJECT_ID, taskId: '60', phase: 'implementation' });

			expect(await hasRunForTask(PROJECT_ID, '60', 'implementation')).toBe(true);
			expect(await hasCompletedRunForTask(PROJECT_ID, '60', 'implementation')).toBe(false);
		});

		it('is true for a failed row (status-agnostic)', async () => {
			const failed = await createRun({
				projectId: PROJECT_ID,
				taskId: '61',
				phase: 'implementation',
			});
			await completeRun(failed, { status: 'failed', error: 'boom' });

			expect(await hasRunForTask(PROJECT_ID, '61', 'implementation')).toBe(true);
		});

		it('is scoped to the project, task, and phase', async () => {
			await seedProject({ id: 'proj-other-runs', repo: 'jkwiecien/other-runs-repo' });
			await createRun({ projectId: PROJECT_ID, taskId: '62', phase: 'implementation' });

			expect(await hasRunForTask('proj-other-runs', '62', 'implementation')).toBe(false);
			expect(await hasRunForTask(PROJECT_ID, '63', 'implementation')).toBe(false);
			expect(await hasRunForTask(PROJECT_ID, '62', 'review')).toBe(false);
		});

		it('does not require a worker id (NULL on every unfederated project)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '64', phase: 'implementation' });
			const row = await getRunByIdFromDb(id);

			expect(row?.workerId).toBeNull();
			expect(await hasRunForTask(PROJECT_ID, '64', 'implementation')).toBe(true);
		});
	});

	describe('storeRunLogs / getRunLogsFromDb', () => {
		it('persists stdout/stderr and reads them back', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });

			await storeRunLogs(id, 'the output', 'the errors');

			expect(await getRunLogsFromDb(id)).toEqual({ stdout: 'the output', stderr: 'the errors' });
		});

		it('upserts on a second store for the same run (one log row per run)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });

			await storeRunLogs(id, 'first', 'firsterr');
			await storeRunLogs(id, 'second', 'seconderr');

			expect(await getRunLogsFromDb(id)).toEqual({ stdout: 'second', stderr: 'seconderr' });
			const rows = await getDb().select().from(runLogs).where(eq(runLogs.runId, id));
			expect(rows).toHaveLength(1);
		});

		it('returns undefined for a run with no logs row', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });
			expect(await getRunLogsFromDb(id)).toBeUndefined();
		});
	});

	describe('listRunsFromDb', () => {
		// Insert rows directly with controlled startedAt so ordering/pagination is
		// deterministic (createRun stamps started_at with now()).
		async function seedRun(overrides: {
			projectId?: string;
			status?: string;
			phase?: string;
			startedAt: Date;
			repository?: string;
			taskId?: string;
			prNumber?: string;
			workerId?: string;
			engine?: string;
			completedAt?: Date;
			durationMs?: number;
			error?: string;
			continuationCount?: number;
			jobPayload?: SwarmJob;
		}): Promise<string> {
			const [row] = await getDb()
				.insert(runs)
				.values({
					projectId: overrides.projectId ?? PROJECT_ID,
					repository: overrides.repository ?? REPO,
					taskId: overrides.taskId ?? 't',
					prNumber: overrides.prNumber,
					workerId: overrides.workerId,
					engine: overrides.engine,
					phase: overrides.phase ?? 'review',
					status: overrides.status ?? 'running',
					startedAt: overrides.startedAt,
					completedAt: overrides.completedAt,
					durationMs: overrides.durationMs,
					error: overrides.error,
					continuationCount: overrides.continuationCount,
					jobPayload: overrides.jobPayload,
				})
				.returning({ id: runs.id });
			return row.id;
		}

		it('filters by project, status, and phase, and counts the filtered set', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			await seedRun({ status: 'completed', phase: 'review', startedAt: new Date('2026-01-01') });
			await seedRun({ status: 'failed', phase: 'planning', startedAt: new Date('2026-01-02') });
			await seedRun({
				projectId: 'proj-other',
				status: 'completed',
				phase: 'review',
				startedAt: new Date('2026-01-03'),
			});

			const byProject = await listRunsFromDb({ projectId: PROJECT_ID, limit: 50, offset: 0 });
			expect(byProject.total).toBe(2);
			expect(byProject.data).toHaveLength(2);

			const byStatus = await listRunsFromDb({ status: 'completed', limit: 50, offset: 0 });
			expect(byStatus.total).toBe(2);

			const byPhase = await listRunsFromDb({ phase: 'planning', limit: 50, offset: 0 });
			expect(byPhase.total).toBe(1);
			expect(byPhase.data[0].phase).toBe('planning');

			const combined = await listRunsFromDb({
				projectId: PROJECT_ID,
				status: 'completed',
				limit: 50,
				offset: 0,
			});
			expect(combined.total).toBe(1);
		});

		// Issue #1182 — `swarm run list --since`'s time window.
		it('keeps only runs started at or after startedSince, and counts the window', async () => {
			await seedRun({ startedAt: new Date('2026-01-01') });
			await seedRun({ startedAt: new Date('2026-02-01') });
			await seedRun({ startedAt: new Date('2026-03-01') });

			const windowed = await listRunsFromDb({
				startedSince: new Date('2026-02-01'),
				limit: 50,
				offset: 0,
			});

			expect(windowed.total).toBe(2);
			expect(windowed.data.map((r) => r.startedAt.getTime())).toEqual([
				new Date('2026-03-01').getTime(),
				new Date('2026-02-01').getTime(),
			]);
		});

		it('orders by startedAt descending', async () => {
			await seedRun({ startedAt: new Date('2026-01-01') });
			await seedRun({ startedAt: new Date('2026-03-01') });
			await seedRun({ startedAt: new Date('2026-02-01') });

			const { data } = await listRunsFromDb({ limit: 50, offset: 0 });
			expect(data.map((r) => r.startedAt.getTime())).toEqual([
				new Date('2026-03-01').getTime(),
				new Date('2026-02-01').getTime(),
				new Date('2026-01-01').getTime(),
			]);
		});

		it('paginates with limit/offset while total reflects the full filtered count', async () => {
			for (let i = 0; i < 5; i++) {
				await seedRun({ startedAt: new Date(2026, 0, i + 1) });
			}

			const page1 = await listRunsFromDb({ limit: 2, offset: 0 });
			expect(page1.total).toBe(5);
			expect(page1.data).toHaveLength(2);
			expect(page1.data[0].startedAt.getTime()).toBe(new Date(2026, 0, 5).getTime());

			const page3 = await listRunsFromDb({ limit: 2, offset: 4 });
			expect(page3.total).toBe(5);
			expect(page3.data).toHaveLength(1);
			expect(page3.data[0].startedAt.getTime()).toBe(new Date(2026, 0, 1).getTime());
		});

		// Issue #1339 — the operator MCP server's `runs_list` filters.
		it('filters by repository, task, pull request, worker and CLI, counting each set', async () => {
			const { worker } = await seedWorker('list');
			const mobile = await seedRun({
				repository: OTHER_REPO,
				startedAt: new Date('2026-01-01'),
			});
			const task = await seedRun({ taskId: '42', startedAt: new Date('2026-01-02') });
			const pr = await seedRun({ prNumber: '77', startedAt: new Date('2026-01-03') });
			const onWorker = await seedRun({ workerId: worker.id, startedAt: new Date('2026-01-04') });
			const onCodex = await seedRun({ engine: 'codex', startedAt: new Date('2026-01-05') });

			const page = (filter: Partial<ListRunsFilter>) =>
				listRunsFromDb({ ...filter, limit: 50, offset: 0 });

			await expect(page({ repository: OTHER_REPO })).resolves.toMatchObject({
				total: 1,
				data: [{ id: mobile }],
			});
			await expect(page({ taskId: '42' })).resolves.toMatchObject({
				total: 1,
				data: [{ id: task }],
			});
			await expect(page({ prNumber: '77' })).resolves.toMatchObject({
				total: 1,
				data: [{ id: pr }],
			});
			await expect(page({ workerId: worker.id })).resolves.toMatchObject({
				total: 1,
				data: [{ id: onWorker }],
			});
			await expect(page({ cli: 'codex' })).resolves.toMatchObject({
				total: 1,
				data: [{ id: onCodex }],
			});
			expect((await page({})).total).toBe(5);
		});

		it('accepts several statuses at once', async () => {
			await seedRun({ status: 'failed', startedAt: new Date('2026-01-01') });
			await seedRun({ status: 'completed', startedAt: new Date('2026-01-02') });
			await seedRun({ status: 'running', startedAt: new Date('2026-01-03') });

			const result = await listRunsFromDb({
				status: ['failed', 'completed'],
				limit: 50,
				offset: 0,
			});

			expect(result.total).toBe(2);
			expect(result.data.map((run) => run.status)).toEqual(['completed', 'failed']);
		});

		it('bounds the started and completed ranges, excluding unfinished runs from the latter', async () => {
			const early = await seedRun({
				status: 'completed',
				startedAt: new Date('2026-01-01'),
				completedAt: new Date('2026-01-02'),
			});
			const late = await seedRun({
				status: 'completed',
				startedAt: new Date('2026-02-01'),
				completedAt: new Date('2026-02-02'),
			});
			const running = await seedRun({ startedAt: new Date('2026-03-01') });

			const startedWindow = await listRunsFromDb({
				startedSince: new Date('2026-01-15'),
				startedBefore: new Date('2026-03-01'),
				limit: 50,
				offset: 0,
			});
			expect(startedWindow.data.map((run) => run.id)).toEqual([late]);
			expect(startedWindow.total).toBe(1);

			const completedWindow = await listRunsFromDb({
				completedSince: new Date('2026-01-01'),
				limit: 50,
				offset: 0,
			});
			expect(completedWindow.data.map((run) => run.id)).toEqual([late, early]);
			expect(completedWindow.data.map((run) => run.id)).not.toContain(running);

			const completedBefore = await listRunsFromDb({
				completedBefore: new Date('2026-02-02'),
				limit: 50,
				offset: 0,
			});
			expect(completedBefore.data.map((run) => run.id)).toEqual([early]);
			expect(completedBefore.total).toBe(1);
		});

		it('sorts by either timestamp in either direction, unfinished runs last by completion', async () => {
			// Started a → b → c, completed b → a, c still running.
			const a = await seedRun({
				status: 'completed',
				startedAt: new Date('2026-01-01'),
				completedAt: new Date('2026-01-10'),
			});
			const b = await seedRun({
				status: 'completed',
				startedAt: new Date('2026-01-02'),
				completedAt: new Date('2026-01-05'),
			});
			const c = await seedRun({ startedAt: new Date('2026-01-03') });

			const ids = async (filter: Partial<ListRunsFilter>) =>
				(await listRunsFromDb({ ...filter, limit: 50, offset: 0 })).data.map((run) => run.id);

			expect(await ids({})).toEqual([c, b, a]);
			expect(await ids({ order: 'asc' })).toEqual([a, b, c]);
			expect(await ids({ sort: 'completedAt' })).toEqual([a, b, c]);
			expect(await ids({ sort: 'completedAt', order: 'asc' })).toEqual([b, a, c]);
		});

		it('carries each row’s duration, retry count, continuation count and error summary', async () => {
			const stored = await seedRun({
				status: 'failed',
				startedAt: new Date('2026-01-01T00:00:00Z'),
				completedAt: new Date('2026-01-01T00:10:00Z'),
				durationMs: 1234,
				error: '\n  Agent exited with code 1\n  at a very long stack trace',
				continuationCount: 2,
				jobPayload: {
					...createMockScmWebhookJob(),
					rateLimitRetryAttempt: 2,
					automaticRetryAttempt: 1,
					dependencyRecheckAttempt: 5,
				} as SwarmJob,
			});
			const derived = await seedRun({
				status: 'completed',
				startedAt: new Date('2026-01-02T00:00:00Z'),
				completedAt: new Date('2026-01-02T00:01:00Z'),
			});
			const running = await seedRun({ startedAt: new Date('2026-01-03T00:00:00Z') });

			const { data } = await listRunsFromDb({ limit: 50, offset: 0 });
			const byId = new Map(data.map((run) => [run.id, run]));

			expect(byId.get(stored)).toMatchObject({
				durationMs: 1234,
				retryCount: 3,
				continuationCount: 2,
				errorSummary: 'Agent exited with code 1',
			});
			expect(byId.get(derived)).toMatchObject({
				durationMs: 60_000,
				retryCount: 0,
				continuationCount: 0,
				errorSummary: null,
			});
			expect(byId.get(running)).toMatchObject({ durationMs: null, errorSummary: null });
		});

		it('returns an empty page and zero total when nothing matches', async () => {
			const result = await listRunsFromDb({ projectId: 'nobody', limit: 10, offset: 0 });
			expect(result).toEqual({ data: [], total: 0 });
		});

		// The authorization boundary the cross-project runs list is bounded by
		// (issue #821): unlike `projectId`, `projectIds` is imposed by the API layer
		// from the caller's memberships, so a run outside it must never come back —
		// neither in the page nor in the count the pager reads. Callers pass a
		// non-empty set; an empty one is short-circuited in the router, since an
		// empty filter here means "no restriction".
		it('restricts the result — page and total — to the accessible-project scope', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			await seedRun({ startedAt: new Date('2026-01-01') });
			await seedRun({ projectId: 'proj-other', startedAt: new Date('2026-01-02') });

			const scoped = await listRunsFromDb({ projectIds: [PROJECT_ID], limit: 50, offset: 0 });
			expect(scoped.total).toBe(1);
			expect(scoped.data.map((run) => run.projectId)).toEqual([PROJECT_ID]);

			const both = await listRunsFromDb({
				projectIds: [PROJECT_ID, 'proj-other'],
				limit: 50,
				offset: 0,
			});
			expect(both.total).toBe(2);
		});

		it('hides deferred attempts with waiting dispatches and keeps settled attempts visible', async () => {
			const rateLimitedRunId = await createRun({
				projectId: PROJECT_ID,
				taskId: 'rate-limited',
				phase: 'implementation',
			});
			await completeRun(rateLimitedRunId, { status: 'deferred', error: 'rate limited' });
			await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: {
					...createMockScmWebhookJob(),
					projectId: PROJECT_ID,
					runId: rateLimitedRunId,
				} as SwarmJob,
				source: 'synthetic',
				waitReason: 'rate-limit',
				runId: rateLimitedRunId,
				state: 'retry-scheduled',
			});

			const capacityRunId = await createRun({
				projectId: PROJECT_ID,
				taskId: 'capacity',
				phase: 'review',
			});
			await completeRun(capacityRunId, { status: 'deferred', error: 'provider capacity' });
			await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: {
					...createMockScmWebhookJob({ deliveryId: 'capacity-dispatch' }),
					projectId: PROJECT_ID,
					runId: capacityRunId,
				} as SwarmJob,
				source: 'synthetic',
				waitReason: 'task-in-flight',
				runId: capacityRunId,
				state: 'pending',
			});

			// No runId means no attempt exists for Runs to display yet.
			const fresh = await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: createMockScmWebhookJob({
					deliveryId: 'fresh-dispatch',
					projectId: PROJECT_ID,
				}),
				source: 'webhook',
			});

			const settledRunId = await createRun({
				projectId: PROJECT_ID,
				taskId: 'settled',
				phase: 'resolve-conflicts',
			});
			await completeRun(settledRunId, { status: 'deferred' });
			const settled = await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: {
					...createMockScmWebhookJob({ deliveryId: 'settled-dispatch' }),
					projectId: PROJECT_ID,
					runId: settledRunId,
				} as SwarmJob,
				source: 'synthetic',
				runId: settledRunId,
				state: 'retry-scheduled',
			});
			await cancelWaitingDispatch(settled.dispatch.id, 'test settled dispatch');

			const all = await listRunsFromDb({ projectId: PROJECT_ID, limit: 50, offset: 0 });
			const ids = all.data.map((r) => r.id);
			expect(ids).toEqual([settledRunId]);
			expect(ids).not.toContain(rateLimitedRunId);
			expect(ids).not.toContain(capacityRunId);
			expect(all.total).toBe(1);

			const deferred = await listRunsFromDb({
				projectId: PROJECT_ID,
				status: 'deferred',
				limit: 50,
				offset: 0,
			});
			expect(deferred.data.map((run) => run.id)).toEqual([settledRunId]);
			expect(deferred.total).toBe(1);

			const queued = await listWaitingDispatches(PROJECT_ID);
			expect(queued.map((dispatch) => dispatch.runId)).toEqual(
				expect.arrayContaining([rateLimitedRunId, capacityRunId, null]),
			);
			expect(queued.map((dispatch) => dispatch.id)).toContain(fresh.dispatch.id);
			expect(queued.map((dispatch) => dispatch.runId)).not.toContain(settledRunId);
		});
	});

	describe('pipeline snapshot reads (issue #1340)', () => {
		const CUTOFF = new Date('2026-06-01T12:00:00Z');
		const BEFORE = new Date('2026-06-01T11:00:00Z');
		const AFTER = new Date('2026-06-01T13:00:00Z');

		async function seedRun(values: {
			projectId?: string;
			status: string;
			startedAt?: Date;
			completedAt?: Date | null;
			cancellation?: CancellationOrigin;
		}): Promise<string> {
			const rows = await getDb()
				.insert(runs)
				.values({
					projectId: values.projectId ?? PROJECT_ID,
					repository: REPO,
					taskId: 't',
					phase: 'review',
					status: values.status,
					startedAt: values.startedAt ?? BEFORE,
					completedAt: values.completedAt ?? null,
					cancellation: values.cancellation,
				})
				.returning({ id: runs.id });
			return rows[0].id;
		}

		it('lists every unsettled run and the runs that failed in the window, newest first', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			const running = await seedRun({
				status: 'running',
				startedAt: new Date('2026-06-01T10:00:00Z'),
			});
			const deferred = await seedRun({
				status: 'deferred',
				startedAt: new Date('2026-05-01T00:00:00Z'),
				completedAt: BEFORE,
			});
			const checkpointed = await seedRun({
				status: 'checkpointed',
				startedAt: new Date('2026-06-01T09:00:00Z'),
				completedAt: AFTER,
			});
			const failedInWindow = await seedRun({
				status: 'failed',
				startedAt: new Date('2026-06-01T11:30:00Z'),
				completedAt: AFTER,
			});
			await seedRun({ status: 'failed', completedAt: BEFORE });
			await seedRun({ status: 'completed', completedAt: AFTER });
			await seedRun({ projectId: 'proj-other', status: 'running' });

			const listed = await listSnapshotRunsForProject(PROJECT_ID, CUTOFF, 10);

			expect(listed.map((run) => run.id)).toEqual([
				failedInWindow,
				running,
				checkpointed,
				deferred,
			]);
		});

		it('bounds the run read', async () => {
			for (let i = 0; i < 3; i++) await seedRun({ status: 'running' });

			expect(await listSnapshotRunsForProject(PROJECT_ID, CUTOFF, 2)).toHaveLength(2);
		});

		it('counts the runs that settled in the window by status, for one project', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			await seedRun({ status: 'completed', completedAt: AFTER });
			await seedRun({ status: 'completed', completedAt: AFTER });
			await seedRun({ status: 'failed', completedAt: AFTER });
			await seedRun({ status: 'deferred', completedAt: AFTER });
			await seedRun({ status: 'completed', completedAt: BEFORE });
			await seedRun({ status: 'running' });
			await seedRun({ projectId: 'proj-other', status: 'completed', completedAt: AFTER });

			expect(await countRunsSettledSinceByStatus(PROJECT_ID, CUTOFF)).toEqual({
				completed: 2,
				failed: 1,
				deferred: 1,
			});
		});

		// Issue #1482: an operator's stop is not a failure — counted apart, not listed.
		it('counts a canceled run as cancelled and leaves it out of the failed list', async () => {
			const failed = await seedRun({ status: 'failed', completedAt: AFTER });
			await seedRun({
				status: 'failed',
				completedAt: AFTER,
				cancellation: { source: 'board-move', requestedAt: AFTER.toISOString() },
			});
			await seedRun({
				status: 'failed',
				completedAt: AFTER,
				cancellation: { source: 'dashboard', requestedAt: AFTER.toISOString() },
			});

			expect(
				(await listSnapshotRunsForProject(PROJECT_ID, CUTOFF, 10)).map((run) => run.id),
			).toEqual([failed]);
			expect(await countRunsSettledSinceByStatus(PROJECT_ID, CUTOFF)).toEqual({
				failed: 1,
				cancelled: 2,
			});
		});
	});

	describe('period statistics (issue #1345)', () => {
		const RANGE = {
			since: new Date('2026-06-01T00:00:00Z'),
			until: new Date('2026-06-02T00:00:00Z'),
		};
		const INSIDE = new Date('2026-06-01T12:00:00Z');
		const BEFORE = new Date('2026-05-31T23:59:59Z');

		async function seedRun(values: {
			projectId?: string;
			kind?: string;
			repository?: string | null;
			phase?: string;
			status?: string;
			prNumber?: string;
			startedAt?: Date;
			completedAt?: Date | null;
			reviewMergeOutcome?: string;
			cancellation?: CancellationOrigin;
		}): Promise<void> {
			await getDb()
				.insert(runs)
				.values({
					projectId: values.projectId ?? PROJECT_ID,
					kind: values.kind ?? 'pipeline',
					repository: values.repository === undefined ? REPO : values.repository,
					taskId: values.kind === undefined || values.kind === 'pipeline' ? 't' : null,
					phase: values.phase ?? 'implementation',
					status: values.status ?? 'completed',
					prNumber: values.prNumber,
					startedAt: values.startedAt ?? INSIDE,
					completedAt: values.completedAt ?? null,
					reviewMergeOutcome: values.reviewMergeOutcome,
					cancellation: values.cancellation,
				});
		}

		it('counts the runs started in the period by status and by phase, for one project', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			await seedRun({ phase: 'planning', status: 'completed' });
			await seedRun({ phase: 'implementation', status: 'completed' });
			await seedRun({ phase: 'implementation', status: 'failed' });
			await seedRun({ phase: 'review', status: 'running' });
			// The bounds are half-open: `since` is in, `until` is out.
			await seedRun({ phase: 'review', status: 'deferred', startedAt: RANGE.since });
			await seedRun({ phase: 'review', status: 'completed', startedAt: RANGE.until });
			await seedRun({ phase: 'review', status: 'completed', startedAt: BEFORE });
			await seedRun({
				kind: WORKER_UPDATE_RUN_KIND,
				repository: null,
				phase: WORKER_UPDATE_RUN_PHASE,
				status: 'completed',
			});
			await seedRun({ projectId: 'proj-other', status: 'completed' });

			expect(await countRunsByStatusAndPhase(PROJECT_ID, RANGE)).toEqual({
				byStatus: { completed: 2, failed: 1, running: 1, deferred: 1 },
				byPhase: { planning: 1, implementation: 2, review: 2 },
			});
		});

		// Issue #1482: a queued phase a board move retired is canceled, not failed.
		it('counts a canceled run as cancelled rather than failed', async () => {
			await seedRun({ phase: 'implementation', status: 'failed' });
			await seedRun({
				phase: 'implementation',
				status: 'failed',
				cancellation: { source: 'board-move', requestedAt: INSIDE.toISOString() },
			});

			expect(await countRunsByStatusAndPhase(PROJECT_ID, RANGE)).toEqual({
				byStatus: { failed: 1, cancelled: 1 },
				byPhase: { implementation: 2 },
			});
		});

		it('answers an empty period with empty tallies', async () => {
			expect(await countRunsByStatusAndPhase(PROJECT_ID, RANGE)).toEqual({
				byStatus: {},
				byPhase: {},
			});
			expect(await countMergedPullRequestsByRepository(PROJECT_ID, RANGE)).toEqual({});
		});

		it('counts distinct merged pull requests per repository by the approving Review run', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			const merged = { phase: 'review', reviewMergeOutcome: 'merged', completedAt: INSIDE };
			await seedRun({ ...merged, prNumber: '1' });
			// A second Review run of the same pull request counts it once.
			await seedRun({ ...merged, prNumber: '1' });
			await seedRun({ ...merged, prNumber: '2' });
			await seedRun({ ...merged, prNumber: '1', repository: OTHER_REPO });
			// Not merged, merged outside the period, not a Review run, another project.
			await seedRun({ ...merged, prNumber: '3', reviewMergeOutcome: 'not-ready' });
			await seedRun({ ...merged, prNumber: '4', completedAt: BEFORE });
			await seedRun({ ...merged, prNumber: '5', completedAt: RANGE.until });
			await seedRun({ ...merged, prNumber: '6', phase: 'implementation' });
			await seedRun({ ...merged, prNumber: '7', projectId: 'proj-other' });

			expect(await countMergedPullRequestsByRepository(PROJECT_ID, RANGE)).toEqual({
				[REPO]: 2,
				[OTHER_REPO]: 1,
			});
		});
	});

	describe('cascade delete', () => {
		it('removes a project’s runs (and their logs) when the project is deleted', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });
			await storeRunLogs(id, 'out', 'err');

			await deleteProjectFromDb(PROJECT_ID);

			expect(await getRunByIdFromDb(id)).toBeUndefined();
			expect(await getRunLogsFromDb(id)).toBeUndefined();
		});

		it('removes a run’s logs when the run itself is deleted', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '1', phase: 'review' });
			await storeRunLogs(id, 'out', 'err');

			await getDb().delete(runs).where(eq(runs.id, id));

			expect(await getRunLogsFromDb(id)).toBeUndefined();
		});
	});

	describe('failOrphanedRunningRuns', () => {
		it('reconciles only the authenticated worker or unfederated startup scope', async () => {
			const owner = await createUser({
				identifier: 'run-owner@example.com',
				displayName: 'Run Owner',
			});
			const workerA = await registerWorker({
				ownerUserId: owner.id,
				displayName: 'worker-a',
				capabilities: ['claude'],
			});
			const workerB = await registerWorker({
				ownerUserId: owner.id,
				displayName: 'worker-b',
				capabilities: ['claude'],
			});
			const unfederatedRun = await createRun({
				projectId: PROJECT_ID,
				taskId: 'local',
				phase: 'review',
			});
			const workerARun = await createRun({
				projectId: PROJECT_ID,
				taskId: 'worker-a',
				phase: 'implementation',
				workerId: workerA.worker.id,
			});
			const workerBRun = await createRun({
				projectId: PROJECT_ID,
				taskId: 'worker-b',
				phase: 'planning',
				workerId: workerB.worker.id,
			});
			const settledWorkerARun = await createRun({
				projectId: PROJECT_ID,
				taskId: 'worker-a-settled',
				phase: 'review',
				workerId: workerA.worker.id,
			});
			await completeRun(settledWorkerARun, { status: 'completed' });

			expect(await failOrphanedRunningRuns('worker A restarted', workerA.worker.id)).toBe(1);
			expect((await getRunByIdFromDb(workerARun))?.status).toBe('failed');
			expect((await getRunByIdFromDb(unfederatedRun))?.status).toBe('running');
			expect((await getRunByIdFromDb(workerBRun))?.status).toBe('running');
			expect((await getRunByIdFromDb(settledWorkerARun))?.status).toBe('completed');

			expect(await failOrphanedRunningRuns('local worker restarted', null)).toBe(1);
			expect((await getRunByIdFromDb(unfederatedRun))?.status).toBe('failed');
			expect((await getRunByIdFromDb(workerBRun))?.status).toBe('running');
		});

		it('returns 0 when there are no running rows', async () => {
			expect(await failOrphanedRunningRuns('nothing to do', null)).toBe(0);
		});
	});

	// Issue #971 — an update is a run. Only a real database settles the partial unique
	// index, the `kind` filters, and that a maintenance row is visible to the runs list
	// while being invisible to every reader that assumes a phase-against-a-worktree.
	describe('worker-update runs (issue #971)', () => {
		const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
		const OTHER_REQUEST_ID = '22222222-2222-4222-8222-222222222222';

		/** A maintenance run for a freshly seeded machine, plus the ids it was written with. */
		async function seedUpdateRun(
			label: string,
			requestId = REQUEST_ID,
			target = 'main',
		): Promise<{ runId: string; workerId: string; ownerUserId: string; machine: string }> {
			const { worker, owner } = await seedWorker(label);
			const runId = await createWorkerUpdateRun({
				projectId: PROJECT_ID,
				workerId: worker.id,
				workerUserId: owner.id,
				requestId,
				target,
				machine: worker.displayName,
			});
			return { runId, workerId: worker.id, ownerUserId: owner.id, machine: worker.displayName };
		}

		describe('createWorkerUpdateRun', () => {
			it('writes the kind, phase, timeout, machine and build, and nothing pipeline-shaped', async () => {
				const { runId, workerId, ownerUserId } = await seedUpdateRun('create');

				const row = await getRunByIdFromDb(runId);
				expect(row).toMatchObject({
					kind: WORKER_UPDATE_RUN_KIND,
					phase: WORKER_UPDATE_RUN_PHASE,
					status: 'running',
					projectId: PROJECT_ID,
					workerId,
					workerUserId: ownerUserId,
					maintenanceRequestId: REQUEST_ID,
					maintenanceTarget: 'main',
					maintenanceMachine: 'worker-create',
					timeoutMs: WORKER_UPDATE_RUN_TIMEOUT_MS,
				});
				expect(row?.repository).toBeNull();
				expect(row?.taskId).toBeNull();
				// Deliberately unlike `createRun`, which seeds one: there is no session to resume.
				expect(row?.agentSessionId).toBeNull();
				expect(row?.jobPayload).toBeNull();
				expect(row?.workItemId).toBeNull();
				expect(row?.prNumber).toBeNull();
			});

			it('refuses a second run for the same request id', async () => {
				const { workerId, ownerUserId } = await seedUpdateRun('unique');

				await expect(
					createWorkerUpdateRun({
						projectId: PROJECT_ID,
						workerId,
						workerUserId: ownerUserId,
						requestId: REQUEST_ID,
						target: 'v2',
						machine: 'worker-unique',
					}),
				).rejects.toThrow();
			});
		});

		describe('settleWorkerUpdateRun', () => {
			// Nothing restarted, so there is nothing to come back from: it completes at once.
			it('completes the run for a reported already-current', async () => {
				const { runId } = await seedUpdateRun('settle-already-current');

				expect(await settleWorkerUpdateRun(REQUEST_ID, 'already-current', 'All good.')).toBe(true);

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('completed');
				expect(row?.maintenanceOutcome).toBe('already-current');
				expect(row?.error).toBeNull();
				expect(row?.completedAt).toBeInstanceOf(Date);
				expect(row?.durationMs).toBeGreaterThanOrEqual(0);
			});

			// Issue #1510 — the daemon reports these before it exits to restart, so they
			// prove the build was selected and not that the machine came back on it. `adopted`
			// is the same restart onto what a peer fetched (issue #973).
			it.each([
				'applied',
				'adopted',
			] as const)('leaves the run running as restarting for a reported %s', async (reported) => {
				const { runId } = await seedUpdateRun(`settle-${reported}`);
				const reportedAt = new Date('2026-12-27T10:00:00Z');

				expect(
					await settleWorkerUpdateRun(REQUEST_ID, reported, 'Applied.', getDb(), {
						reportedAt,
						previousCommit: 'aaaaaaa',
					}),
				).toBe(true);

				const row = await getRunByIdFromDb(runId);
				expect(row).toMatchObject({
					status: 'running',
					error: null,
					completedAt: null,
					maintenanceOutcome: 'restarting',
					maintenanceReportedAt: reportedAt,
					maintenancePreviousCommit: 'aaaaaaa',
				});
			});

			// `declined` fails rather than completes on purpose: a `completed` row would say
			// the machine moved, and "this host has not opted in" is the actionable reason.
			it.each([
				'declined',
				'refused',
				'failed',
			] as const)('fails the run for a reported %s, carrying the machine’s own words', async (reported) => {
				const { runId } = await seedUpdateRun(`settle-${reported}`);

				await settleWorkerUpdateRun(REQUEST_ID, reported, 'The install root is dirty.');

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('failed');
				expect(row?.error).toBe('The install root is dirty.');
			});

			it('is idempotent on a duplicate report, keeping the first report’s instant', async () => {
				const { runId } = await seedUpdateRun('settle-duplicate');
				const first = new Date('2026-12-27T10:00:00Z');
				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.', getDb(), {
					reportedAt: first,
					previousCommit: null,
				});

				expect(await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.')).toBe(true);

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('running');
				expect(row?.maintenanceReportedAt).toEqual(first);
			});

			// A restart report must never reopen a run the come-back already settled.
			it('does not reopen a run the come-back has already settled', async () => {
				const { runId } = await seedUpdateRun('settle-after-come-back');
				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.');
				await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' });

				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.');

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('completed');
				expect(row?.maintenanceOutcome).toBe('updated');
			});

			// Unguarded on the current status, and this is why: the machine's answer is
			// authoritative for the request it names, so a row the control plane had already
			// given up on is corrected rather than left saying something that did not happen.
			it('corrects a run the stale sweep had already failed', async () => {
				const { runId } = await seedUpdateRun('settle-reaped');
				// Past the row's own `timeout_ms`, which is what bounds the sweep for it.
				await getDb()
					.update(runs)
					.set({ startedAt: new Date(Date.now() - WORKER_UPDATE_RUN_TIMEOUT_MS - 60_000) })
					.where(eq(runs.id, runId));
				await failStaleRunningRuns(60 * 60 * 1000, 0, 'reconciled as stale');
				expect((await getRunByIdFromDb(runId))?.status).toBe('failed');

				await settleWorkerUpdateRun(REQUEST_ID, 'already-current', 'Already current.');

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('completed');
				expect(row?.error).toBeNull();
			});

			it('reopens a reaped run as restarting when the machine reports it applied', async () => {
				const { runId } = await seedUpdateRun('settle-reaped-applied');
				await getDb()
					.update(runs)
					.set({ startedAt: new Date(Date.now() - WORKER_UPDATE_RUN_TIMEOUT_MS - 60_000) })
					.where(eq(runs.id, runId));
				await failStaleRunningRuns(60 * 60 * 1000, 0, 'reconciled as stale');

				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.');

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('running');
				expect(row?.maintenanceOutcome).toBe('restarting');
				expect(row?.error).toBeNull();
			});

			it('answers false for a request no run was created for', async () => {
				expect(await settleWorkerUpdateRun(OTHER_REQUEST_ID, 'applied', 'Applied.')).toBe(false);
			});
		});

		// Issue #1510 — the run of a machine that applied is settled by what became of it.
		describe('the come-back', () => {
			const REPORTED_AT = new Date('2026-12-27T10:00:00Z');

			async function seedRestarting(label: string) {
				const seeded = await seedUpdateRun(label);
				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.', getDb(), {
					reportedAt: REPORTED_AT,
					previousCommit: 'aaaaaaa',
				});
				return seeded;
			}

			it('completes a restarting run on a come-back, as updated', async () => {
				const { runId } = await seedRestarting('come-back');

				expect(await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' })).toBe(true);

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('completed');
				expect(row?.maintenanceOutcome).toBe('updated');
				expect(row?.error).toBeNull();
				expect(row?.completedAt).toBeInstanceOf(Date);
			});

			it('gives up on a restarting run by its request, and only once', async () => {
				const { runId } = await seedRestarting('never-came-back');

				expect(
					await settleWorkerUpdateComeBack(
						{ requestId: REQUEST_ID },
						{ outcome: 'never-came-back', error: 'never came back' },
					),
				).toBe(true);
				expect(
					await settleWorkerUpdateComeBack(
						{ requestId: REQUEST_ID },
						{ outcome: 'never-came-back', error: 'again' },
					),
				).toBe(false);

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('failed');
				expect(row?.maintenanceOutcome).toBe('never-came-back');
				expect(row?.error).toBe('never came back');
			});

			// The late come-back: the failure is no longer true, so it is corrected.
			it('corrects a run given up on when the machine comes back later', async () => {
				const { runId } = await seedRestarting('came-back-late');
				await settleWorkerUpdateComeBack(
					{ runId },
					{ outcome: 'never-came-back', error: 'never came back' },
				);

				expect(await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' })).toBe(true);

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('completed');
				expect(row?.maintenanceOutcome).toBe('updated');
				expect(row?.error).toBeNull();
			});

			it('never lets a give-up overwrite a run that came back', async () => {
				const { runId } = await seedRestarting('give-up-after-come-back');
				await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' });

				expect(
					await settleWorkerUpdateComeBack(
						{ runId },
						{ outcome: 'never-came-back', error: 'never came back' },
					),
				).toBe(false);
				expect((await getRunByIdFromDb(runId))?.status).toBe('completed');
			});

			it('never settles a run whose machine has not answered, or refused', async () => {
				const { runId } = await seedUpdateRun('not-answered');
				expect(await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' })).toBe(false);

				await settleWorkerUpdateRun(REQUEST_ID, 'refused', 'The install root is dirty.');
				expect(await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' })).toBe(false);
				expect((await getRunByIdFromDb(runId))?.maintenanceOutcome).toBe('failed');
			});

			it('lists the machine’s runs a reconnect could settle', async () => {
				const { runId, workerId } = await seedRestarting('awaiting');

				expect((await listWorkerUpdateRunsAwaitingComeBack(workerId)).map((run) => run.id)).toEqual(
					[runId],
				);

				await settleWorkerUpdateComeBack({ runId }, { outcome: 'never-came-back', error: 'x' });
				expect((await listWorkerUpdateRunsAwaitingComeBack(workerId)).map((run) => run.id)).toEqual(
					[runId],
				);

				await settleWorkerUpdateComeBack({ runId }, { outcome: 'updated' });
				expect(await listWorkerUpdateRunsAwaitingComeBack(workerId)).toEqual([]);
			});

			it('lists only runs reported before the cut-off as overdue', async () => {
				const { runId } = await seedRestarting('overdue');

				expect(await listOverdueRestartingWorkerUpdateRuns(REPORTED_AT)).toEqual([]);
				expect(
					(await listOverdueRestartingWorkerUpdateRuns(new Date(REPORTED_AT.getTime() + 1))).map(
						(run) => run.id,
					),
				).toEqual([runId]);
			});
		});

		describe('supersedeWorkerUpdateRun', () => {
			it('fails only the still-running update run of that machine', async () => {
				const { runId: settledRun, workerId, ownerUserId } = await seedUpdateRun('supersede');
				await settleWorkerUpdateRun(REQUEST_ID, 'already-current', 'Already current.');
				const liveRun = await createWorkerUpdateRun({
					projectId: PROJECT_ID,
					workerId,
					workerUserId: ownerUserId,
					requestId: OTHER_REQUEST_ID,
					target: 'v2',
					machine: 'worker-supersede',
				});

				await supersedeWorkerUpdateRun(workerId, 'v3');

				expect((await getRunByIdFromDb(liveRun))?.status).toBe('failed');
				expect((await getRunByIdFromDb(liveRun))?.error).toContain('v3');
				// A settled run is a record of what happened and is never rewritten.
				expect((await getRunByIdFromDb(settledRun))?.status).toBe('completed');
			});

			// Issue #1510 — a machine that applied has answered its request; a later request
			// does not change what became of it, so the come-back still decides that run.
			it('leaves a run whose machine applied and is restarting alone', async () => {
				const { runId, workerId } = await seedUpdateRun('supersede-restarting');
				await settleWorkerUpdateRun(REQUEST_ID, 'applied', 'Applied.');

				await supersedeWorkerUpdateRun(workerId, 'v3');

				const row = await getRunByIdFromDb(runId);
				expect(row?.status).toBe('running');
				expect(row?.maintenanceOutcome).toBe('restarting');
			});

			it('leaves another machine’s running update run alone', async () => {
				const mine = await seedUpdateRun('supersede-mine');
				const theirs = await seedUpdateRun('supersede-theirs', OTHER_REQUEST_ID, 'v2');

				await supersedeWorkerUpdateRun(mine.workerId, 'v3');

				expect((await getRunByIdFromDb(theirs.runId))?.status).toBe('running');
			});
		});

		describe('what it is and is not visible to', () => {
			it('appears in the runs list, which is the whole point', async () => {
				const { runId } = await seedUpdateRun('visible');

				const { data } = await listRunsFromDb({ limit: 50, offset: 0, projectId: PROJECT_ID });

				expect(data.map((row) => row.id)).toContain(runId);
			});

			it('can be isolated by the list’s own phase filter', async () => {
				const { runId } = await seedUpdateRun('filterable');
				await createRun({ projectId: PROJECT_ID, taskId: 'pipeline', phase: 'review' });

				const { data } = await listRunsFromDb({
					limit: 50,
					offset: 0,
					phase: WORKER_UPDATE_RUN_PHASE,
				});

				expect(data.map((row) => row.id)).toEqual([runId]);
			});

			// The acceptance criterion: nothing that reasons about a phase-against-a-worktree
			// treats it as one.
			it('is invisible to every pipeline-scoped reader', async () => {
				const { runId, workerId } = await seedUpdateRun('invisible');

				// Project concurrency / the project-delete guard.
				expect(await countRunningRunsForProject(PROJECT_ID)).toBe(0);
				// Stalled detection — the read model the fifth criterion names.
				expect(await listTaskActivitySince({ since: new Date(0) })).toEqual([]);
				// The retry / worktree-pinning questions, asked with the row's own null task id.
				expect(await hasLiveRunForTask(PROJECT_ID, WORKER_UPDATE_RUN_PHASE)).toBe(false);
				expect(await hasResumableDeferredRun(PROJECT_ID, WORKER_UPDATE_RUN_PHASE)).toBe(false);
				// The review ledger and the board-card link.
				expect(
					await getLatestRunForTask(PROJECT_ID, REPO, WORKER_UPDATE_RUN_PHASE, 'review'),
				).toBeUndefined();
				expect(await hasRunForTask(PROJECT_ID, WORKER_UPDATE_RUN_PHASE, 'review')).toBe(false);
				expect(await findBoardItemIdForTask(PROJECT_ID, WORKER_UPDATE_RUN_PHASE)).toBeUndefined();
				// The reconciler's orphan backfill.
				expect(await listDeferredRunsWithoutActiveDispatch()).toEqual([]);
				// And the worker's own startup reap, which narrows on the very `worker_id`
				// this row records — the restart the update asked for must not fail its run.
				expect(await failOrphanedRunningRuns('worker restarted', workerId)).toBe(0);
				expect((await getRunByIdFromDb(runId))?.status).toBe('running');
			});

			// Deliberately *not* filtered: this is the settle-of-last-resort that makes "it
			// settles like any other run" true for a machine that never answers.
			it('is settled by the stale sweep once its own timeout is past', async () => {
				const { runId } = await seedUpdateRun('reaped');
				const young = await seedUpdateRun('young', OTHER_REQUEST_ID, 'v2');
				await getDb()
					.update(runs)
					.set({ startedAt: new Date(Date.now() - WORKER_UPDATE_RUN_TIMEOUT_MS - 60_000) })
					.where(eq(runs.id, runId));

				await failStaleRunningRuns(60 * 60 * 1000, 0, 'reconciled as stale');

				expect((await getRunByIdFromDb(runId))?.status).toBe('failed');
				expect((await getRunByIdFromDb(young.runId))?.status).toBe('running');
			});
		});
	});

	describe('failStaleRunningRuns', () => {
		it('fails only running rows older than the cutoff, sparing fresh and settled ones', async () => {
			const stale = await createRun({ projectId: PROJECT_ID, taskId: '20', phase: 'review' });
			const fresh = await createRun({ projectId: PROJECT_ID, taskId: '21', phase: 'planning' });
			const settledOld = await createRun({
				projectId: PROJECT_ID,
				taskId: '22',
				phase: 'implementation',
			});
			await completeRun(settledOld, { status: 'completed' });
			// Backdate the stale row and the settled row well past any plausible timeout.
			const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
			await getDb()
				.update(runs)
				.set({ startedAt: old })
				.where(inArray(runs.id, [stale, settledOld]));

			const count = await failStaleRunningRuns(60 * 60 * 1000, 0, 'reconciled as stale');

			expect(count).toBe(1);
			const staleRow = await getRunByIdFromDb(stale);
			expect(staleRow?.status).toBe('failed');
			expect(staleRow?.error).toBe('reconciled as stale');
			expect(staleRow?.completedAt).toBeInstanceOf(Date);
			// A running row inside the cutoff is a genuine in-flight run — untouched.
			expect((await getRunByIdFromDb(fresh))?.status).toBe('running');
			// A settled row is never rewritten, however old.
			expect((await getRunByIdFromDb(settledOld))?.status).toBe('completed');
		});

		it('returns 0 when no running row predates the cutoff', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '23', phase: 'review' });
			expect(await failStaleRunningRuns(60 * 60 * 1000, 0, 'noop')).toBe(0);
		});

		it('evaluates row-specific timeoutMs when reconciling stale runs', async () => {
			// A run with 2 hours timeout started 1.5 hours ago should NOT be failed.
			const longRun = await createRun({
				projectId: PROJECT_ID,
				taskId: '24',
				phase: 'implementation',
				timeoutMs: 2 * 60 * 60 * 1000, // 2 hours
			});
			// A run with 30 min timeout started 1 hour ago SHOULD be failed.
			const shortRun = await createRun({
				projectId: PROJECT_ID,
				taskId: '25',
				phase: 'implementation',
				timeoutMs: 30 * 60 * 1000, // 30 mins
			});

			const oldLong = new Date(Date.now() - 1.5 * 60 * 60 * 1000); // 1.5 hours ago
			const oldShort = new Date(Date.now() - 1 * 60 * 60 * 1000); // 1 hour ago

			await getDb().update(runs).set({ startedAt: oldLong }).where(eq(runs.id, longRun));
			await getDb().update(runs).set({ startedAt: oldShort }).where(eq(runs.id, shortRun));

			const count = await failStaleRunningRuns(
				45 * 60 * 1000, // default timeout
				10 * 60 * 1000, // margin
				'reconciled as stale',
			);

			expect(count).toBe(1);
			expect((await getRunByIdFromDb(longRun))?.status).toBe('running');
			expect((await getRunByIdFromDb(shortRun))?.status).toBe('failed');
		});
	});

	describe('agentSessionId', () => {
		it('seeds agentSessionId with the run id on createRun and round-trips it', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '55', phase: 'planning' });
			const row = await getRunByIdFromDb(id);
			// createRun uses the row id as the deterministic Claude session handle.
			expect(row?.agentSessionId).toBe(id);
		});

		it('leaves agentSessionId intact when completeRun omits it (a resumable defer)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '55', phase: 'planning' });
			await completeRun(id, { status: 'deferred', engine: 'claude' });
			const row = await getRunByIdFromDb(id);
			expect(row?.agentSessionId).toBe(id);
		});

		it('clears agentSessionId when completeRun passes null (a non-resumable settle)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '55', phase: 'planning' });
			await completeRun(id, { status: 'failed', engine: 'claude', agentSessionId: null });
			const row = await getRunByIdFromDb(id);
			expect(row?.agentSessionId).toBeNull();
		});
	});

	// Issue #742 — the durable trace a terminally abandoned Review leaves. It is
	// the record an operator finds instead of a worker log, so what matters is that
	// it lands terminal in one write and cannot be mistaken for live or resumable
	// work by the retention/liveness readers above.
	describe('createFailedRun', () => {
		const jobPayload = createMockScmWebhookJob() as SwarmJob;

		it('inserts one already-terminal row carrying its reason and payload', async () => {
			const id = await createFailedRun({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '42',
				phase: 'review',
				prNumber: '42',
				jobPayload,
				error: 'Review abandoned: the source-control provider never answered.',
			});

			const row = await getRunByIdFromDb(id);
			expect(row).toMatchObject({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '42',
				phase: 'review',
				prNumber: '42',
				status: 'failed',
				error: 'Review abandoned: the source-control provider never answered.',
			});
			expect(row?.completedAt).toBeInstanceOf(Date);
			// No agent ran, so there is no session to resume and no board card to link.
			expect(row?.agentSessionId).toBeNull();
			expect(row?.workItemId).toBeNull();
			expect(row?.jobPayload).toMatchObject({ type: 'scm' });
		});

		it('is neither live nor resumable, so it pins no worktree and blocks no later run', async () => {
			await createFailedRun({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '43',
				phase: 'review',
				error: 'Review abandoned.',
			});

			expect(await hasLiveRunForTask(PROJECT_ID, '43')).toBe(false);
			expect(await hasResumableDeferredRun(PROJECT_ID, '43')).toBe(false);
		});

		it('is listed in the runs read model an operator actually looks at', async () => {
			await createFailedRun({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '44',
				phase: 'review',
				error: 'Review abandoned.',
			});

			const { data } = await listRunsFromDb({ projectId: PROJECT_ID, limit: 10, offset: 0 });
			expect(data.map((row) => row.taskId)).toContain('44');
		});

		it('persists the abandonment’s diagnosis when it carries one (issue #1203)', async () => {
			const failureDiagnosis = abandonedReviewDiagnosis({
				kind: 'review-waiting-for-checks',
				waitMinutes: 2,
			});
			const id = await createFailedRun({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '45',
				phase: 'review',
				error: "Review didn't start yet.",
				failureDiagnosis,
			});

			expect((await getRunByIdFromDb(id))?.failureDiagnosis).toEqual(failureDiagnosis);
		});
	});

	describe('hasResumableDeferredRun', () => {
		it('is true for a claude PM-phase run deferred with its session preserved', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'planning' });
			await completeRun(id, { status: 'deferred', engine: 'claude' });
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(true);
		});

		it('is false when the deferred run cleared its session (non-resumable)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'implementation' });
			await completeRun(id, { status: 'deferred', engine: 'claude', agentSessionId: null });
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(false);
		});

		it('is true for a non-claude engine', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'implementation' });
			await completeRun(id, { status: 'deferred', engine: 'antigravity' });
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(true);
		});

		it('is true for a non-PM phase (e.g. review)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'review' });
			await completeRun(id, { status: 'deferred', engine: 'claude' });
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(true);
		});

		it('is false for a settled (non-deferred) run', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'planning' });
			await completeRun(id, { status: 'completed', engine: 'claude' });
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(false);
		});

		it('is true for a failed run with its session preserved', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'planning' });
			await completeRun(id, {
				status: 'failed',
				engine: 'claude',
				agentSessionId: '11111111-1111-4111-8111-111111111111',
			});
			expect(await hasResumableDeferredRun(PROJECT_ID, '80')).toBe(true);
		});

		it('scopes to the given project and task', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '80', phase: 'planning' });
			await completeRun(id, { status: 'deferred', engine: 'claude' });
			expect(await hasResumableDeferredRun(PROJECT_ID, '81')).toBe(false);
			expect(await hasResumableDeferredRun('proj-other', '80')).toBe(false);
		});
	});

	/**
	 * The `checkpointed` retry-pending status (issue #503). These run against real SQL
	 * because every one of them is a *query* claim: which rows the retention pin sees,
	 * which the runs list hides, and which columns survive a retry.
	 */
	describe('checkpointed runs (Tier 2, issue #503)', () => {
		const CHECKPOINT = {
			phase: 'implementation' as const,
			completed: ['Added the schema and its tests'],
			remaining: ['Update the docs', 'Run the focused tests'],
			decisions: [],
			workingTree: { modified: ['src/config/schema.ts'], added: [], deleted: [] },
		};

		async function checkpointedRun(taskId: string, continuationCount = 1): Promise<string> {
			const id = await createRun({ projectId: PROJECT_ID, taskId, phase: 'implementation' });
			await completeRun(id, {
				status: 'checkpointed',
				engine: 'claude',
				error: 'rate limited',
				agentSessionId: null,
				checkpoint: CHECKPOINT,
				continuationCount,
				// Issue #1256: one progress-bearing continuation, then a stall per extra one.
				continuationProgressCount: 1,
				continuationNoProgressStreak: continuationCount - 1,
			});
			return id;
		}

		it('persists the checkpoint and the spent continuation count', async () => {
			const id = await checkpointedRun('120');

			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('checkpointed');
			expect(row?.agentSessionId).toBeNull();
			expect(row?.checkpoint).toEqual(CHECKPOINT);
			expect(row?.continuationCount).toBe(1);
			expect(row?.continuationProgressCount).toBe(1);
			expect(row?.continuationNoProgressStreak).toBe(0);
		});

		// The retention pin cannot key on `agent_session_id` here: a checkpointed row has
		// none by design, and pruning its checkout would delete the tree its checkpoint
		// describes.
		it('pins the task checkout even though it holds no session id', async () => {
			await checkpointedRun('121');
			expect(await hasResumableDeferredRun(PROJECT_ID, '121')).toBe(true);
		});

		it('is hidden from the runs list while a dispatch is waiting on it, like a deferred row', async () => {
			const id = await checkpointedRun('122');
			await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: {
					...createMockScmWebhookJob({ deliveryId: 'checkpointed-dispatch' }),
					projectId: PROJECT_ID,
					runId: id,
				} as SwarmJob,
				source: 'synthetic',
				waitReason: 'rate-limit',
				runId: id,
				state: 'retry-scheduled',
			});

			const { data } = await listRunsFromDb({ projectId: PROJECT_ID, limit: 50, offset: 0 });
			expect(data.map((row) => row.id)).not.toContain(id);
		});

		// The count is the bound on the fallback, so the very retry the fallback scheduled
		// must not reset it — otherwise the loop is unbounded.
		it('keeps the continuation count and checkpoint through a retry', async () => {
			const id = await checkpointedRun('123', 2);

			expect(await resetRunToRunning(id, undefined, 'checkpointed')).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.status).toBe('running');
			expect(row?.continuationCount).toBe(2);
			expect(row?.continuationProgressCount).toBe(1);
			expect(row?.continuationNoProgressStreak).toBe(1);
			expect(row?.checkpoint).toEqual(CHECKPOINT);
		});

		// "Reset & restart" is the one action that forgives the spent budget: it discards
		// the checkout, so the checkpoint describes a tree that no longer exists.
		it('clears both on a reset-and-restart', async () => {
			const id = await checkpointedRun('124', 2);

			await clearRunRecovery(id);
			const row = await getRunByIdFromDb(id);
			expect(row?.continuationCount).toBe(0);
			expect(row?.continuationProgressCount).toBe(0);
			expect(row?.continuationNoProgressStreak).toBe(0);
			expect(row?.checkpoint).toBeNull();
		});

		it('can be terminated through the deferred-cancellation path, preserving no session', async () => {
			const id = await checkpointedRun('125');
			await createDispatch({
				projectId: PROJECT_ID,
				jobPayload: {
					...createMockScmWebhookJob({ deliveryId: 'checkpointed-cancel' }),
					projectId: PROJECT_ID,
					runId: id,
				} as SwarmJob,
				source: 'synthetic',
				waitReason: 'rate-limit',
				runId: id,
				state: 'retry-scheduled',
			});

			const result = await cancelDeferredRunInDb(id, 'Cancelled by user', {
				source: 'dashboard',
				requestedAt: new Date().toISOString(),
			});

			expect(result.success).toBe(true);
			expect(result.dispatch).not.toBeNull();
			expect(result.preservedSession).toBeNull();
			expect((await getRunByIdFromDb(id))?.status).toBe('failed');
		});
	});

	// The optional-`excludeRunId` form the provision-time lease-liveness check uses
	// (issue #427); the #424 reset path's always-excluded form is covered above.
	describe('hasLiveRunForTask without an excluded run (issue #427)', () => {
		it('is true while a run for the task is running', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'review' });
			expect(await hasLiveRunForTask(PROJECT_ID, '85')).toBe(true);
		});

		it('is false once that run settles', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'review' });
			await completeRun(id, { status: 'completed', engine: 'claude' });
			expect(await hasLiveRunForTask(PROJECT_ID, '85')).toBe(false);
		});

		it('is false when the only running run is the excluded asking run', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'review' });
			expect(await hasLiveRunForTask(PROJECT_ID, '85', id)).toBe(false);
		});

		it('is true when another run for the task is running alongside the asking one', async () => {
			const mine = await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'review' });
			await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'respond-to-review' });
			expect(await hasLiveRunForTask(PROJECT_ID, '85', mine)).toBe(true);
		});

		it('scopes to the given project and task', async () => {
			await createRun({ projectId: PROJECT_ID, taskId: '85', phase: 'review' });
			expect(await hasLiveRunForTask(PROJECT_ID, '86')).toBe(false);
			expect(await hasLiveRunForTask('proj-other', '85')).toBe(false);
		});
	});

	describe('markReviewRunSuperseded (issue #1080)', () => {
		it('stamps the run once and keeps the first instant across a repeat', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '8f', phase: 'review' });
			await completeRun(id, { status: 'completed', engine: 'claude', reviewVerdict: 'approve' });

			expect(await markReviewRunSuperseded(id)).toBe(true);
			const first = (await getRunByIdFromDb(id))?.reviewSupersededAt;
			expect(first).toBeInstanceOf(Date);

			expect(await markReviewRunSuperseded(id)).toBe(false);
			expect((await getRunByIdFromDb(id))?.reviewSupersededAt).toEqual(first);
		});

		it('reports a run id that matches no row', async () => {
			expect(await markReviewRunSuperseded('00000000-0000-0000-0000-000000000000')).toBe(false);
		});
	});

	describe('findApprovedReviewRunForRearm (issue #1128)', () => {
		const OUTCOMES = ['not-eligible', 'retry-exhausted'] as const;
		const key = { projectId: PROJECT_ID, repository: REPO, prNumber: '70', headSha: 'sha-h' };

		/** A completed Review run on PR 70 whose merge stopped with `outcome` at `head`. */
		async function approvedRun(
			taskId: string,
			opts: {
				verdict?: 'approve' | 'request-changes';
				outcome?: string;
				head?: string;
				prNumber?: string;
				repository?: string;
			} = {},
		): Promise<string> {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId,
				phase: 'review',
				prNumber: opts.prNumber ?? '70',
				repository: opts.repository ?? REPO,
			});
			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				reviewVerdict: opts.verdict ?? 'approve',
			});
			await updateReviewMergeOutcome(id, {
				status: opts.outcome ?? 'not-eligible',
				message: 'stopped',
				attempt: 0,
				approvedHeadSha: opts.head ?? 'sha-h',
			});
			return id;
		}

		it('finds the approval whose merge stopped at this head with a re-armable outcome', async () => {
			const id = await approvedRun('70');

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toEqual({ id, taskId: '70' });
		});

		it('also finds one that exhausted its wait for the head’s checks', async () => {
			const id = await approvedRun('70', { outcome: 'retry-exhausted' });

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toEqual({ id, taskId: '70' });
		});

		it.each([
			['a request-changes verdict', { verdict: 'request-changes' as const }],
			['a merged outcome', { outcome: 'merged' }],
			['a policy-blocked outcome', { outcome: 'policy-blocked' }],
			['another pull request', { prNumber: '71' }],
			['another repository', { repository: OTHER_REPO }],
			['a merge generation advanced onto another head', { head: 'sha-updated' }],
		])('ignores %s', async (_label, opts) => {
			await approvedRun('70', opts);

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toBeUndefined();
		});

		it('ignores a run with no merge outcome yet', async () => {
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '70',
				phase: 'review',
				prNumber: '70',
			});
			await completeRun(id, { status: 'completed', engine: 'claude', reviewVerdict: 'approve' });

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toBeUndefined();
		});

		it('ignores a superseded approval', async () => {
			const id = await approvedRun('70');
			await markReviewRunSuperseded(id);

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toBeUndefined();
		});

		it('returns the latest of two matching approvals', async () => {
			const older = await approvedRun('70');
			const newer = await approvedRun('70');
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-01T00:00:00Z') })
				.where(eq(runs.id, older));
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-02T00:00:00Z') })
				.where(eq(runs.id, newer));

			expect(await findApprovedReviewRunForRearm(key, OUTCOMES)).toEqual({
				id: newer,
				taskId: '70',
			});
		});
	});

	describe('listParkedApprovalsAtMergeHead (issue #1445)', () => {
		const OUTCOMES = ['not-eligible', 'retry-exhausted'] as const;
		const key = { projectId: PROJECT_ID, repository: REPO, prNumber: '74', headSha: 'sha-b' };

		/**
		 * A completed Review run on PR 74 that reviewed `reviewed` (or names no head
		 * when `null`), whose merge generation stopped at `parkedAt` with `outcome`.
		 */
		async function parkedRun(
			opts: {
				reviewed?: string | null;
				parkedAt?: string;
				outcome?: string;
				verdict?: 'approve' | 'request-changes';
			} = {},
		): Promise<string> {
			const reviewed = opts.reviewed === undefined ? 'sha-b' : opts.reviewed;
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: '74',
				phase: 'review',
				prNumber: '74',
				...(reviewed !== null
					? {
							jobPayload: createMockScmWebhookJob({
								event: createMockScmEvent({ headSha: reviewed }),
							}),
						}
					: {}),
			});
			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				reviewVerdict: opts.verdict ?? 'approve',
			});
			await updateReviewMergeOutcome(id, {
				status: opts.outcome ?? 'not-eligible',
				message: 'refused',
				attempt: 0,
				approvedHeadSha: opts.parkedAt ?? 'sha-b',
			});
			return id;
		}

		// `#2254`: an approval whose merge advanced onto `sha-b` and was refused there,
		// plus the no-fix hand-back's Review of `sha-b` itself.
		it('returns every approval parked at the head, each with the head it reviewed', async () => {
			const advanced = await parkedRun({ reviewed: 'sha-x' });
			const own = await parkedRun({ outcome: 'retry-exhausted' });
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-01T00:00:00Z') })
				.where(eq(runs.id, advanced));
			await getDb()
				.update(runs)
				.set({ completedAt: new Date('2026-01-02T00:00:00Z') })
				.where(eq(runs.id, own));

			expect(await listParkedApprovalsAtMergeHead(key, OUTCOMES)).toEqual([
				{ id: advanced, reviewedHeadSha: 'sha-x' },
				{ id: own, reviewedHeadSha: 'sha-b' },
			]);
		});

		it('falls back to the parked head for a run whose payload names none', async () => {
			const id = await parkedRun({ reviewed: null });

			expect(await listParkedApprovalsAtMergeHead(key, OUTCOMES)).toEqual([
				{ id, reviewedHeadSha: 'sha-b' },
			]);
		});

		it.each([
			['a request-changes verdict', { verdict: 'request-changes' as const }],
			['a merged outcome', { outcome: 'merged' }],
			['a merge still waiting (not-ready)', { outcome: 'not-ready' }],
			['a merge generation advanced off the head (stale-base)', { outcome: 'stale-base' }],
			['a merge generation parked at another head', { parkedAt: 'sha-c' }],
		])('ignores %s', async (_label, opts) => {
			await parkedRun(opts);

			expect(await listParkedApprovalsAtMergeHead(key, OUTCOMES)).toEqual([]);
		});

		it('ignores an already superseded approval', async () => {
			const id = await parkedRun();
			await markReviewRunSuperseded(id);

			expect(await listParkedApprovalsAtMergeHead(key, OUTCOMES)).toEqual([]);
		});

		it('returns nothing for no outcomes', async () => {
			await parkedRun();

			expect(await listParkedApprovalsAtMergeHead(key, [])).toEqual([]);
		});
	});

	describe('findUpdatedHeadReviewRun / claimUpdatedHeadChecksRerun (issue #1433)', () => {
		const key = { projectId: PROJECT_ID, repository: REPO, prNumber: '72', headSha: 'sha-updated' };

		/**
		 * A completed Review run on PR 72 that reviewed `reviewed` and approved it,
		 * whose merge automation then advanced onto `advancedTo` (a base update).
		 */
		async function updatedRun(
			opts: {
				reviewed?: string | null;
				advancedTo?: string;
				prNumber?: string;
				verdict?: 'approve' | 'request-changes';
			} = {},
		): Promise<string> {
			const reviewed = opts.reviewed === undefined ? 'sha-reviewed' : opts.reviewed;
			const id = await createRun({
				projectId: PROJECT_ID,
				taskId: opts.prNumber ?? '72',
				phase: 'review',
				prNumber: opts.prNumber ?? '72',
				...(reviewed !== null
					? {
							jobPayload: createMockScmWebhookJob({
								event: createMockScmEvent({ headSha: reviewed }),
							}),
						}
					: {}),
			});
			await completeRun(id, {
				status: 'completed',
				engine: 'claude',
				reviewVerdict: opts.verdict ?? 'approve',
			});
			await updateReviewMergeOutcome(id, {
				status: 'stale-base',
				message: 'advanced',
				attempt: 0,
				approvedHeadSha: opts.advancedTo ?? 'sha-updated',
			});
			return id;
		}

		it('finds the approval whose merge advanced onto a head it did not review', async () => {
			const id = await updatedRun();

			expect(await findUpdatedHeadReviewRun(key)).toEqual({
				id,
				checksRerunHeadSha: null,
				checksRerunAt: null,
			});
		});

		it.each([
			['the approved head itself (never advanced)', { reviewed: 'sha-updated' }],
			['a run whose payload names no reviewed head', { reviewed: null }],
			['a merge generation on another head', { advancedTo: 'sha-other' }],
			['another pull request', { prNumber: '73' }],
			['a request-changes verdict', { verdict: 'request-changes' as const }],
		])('ignores %s', async (_label, opts) => {
			await updatedRun(opts);

			expect(await findUpdatedHeadReviewRun(key)).toBeUndefined();
		});

		it('ignores a superseded approval', async () => {
			const id = await updatedRun();
			await markReviewRunSuperseded(id);

			expect(await findUpdatedHeadReviewRun(key)).toBeUndefined();
		});

		it('claims the re-run once per head, and stamps it on the run', async () => {
			const id = await updatedRun();

			expect(await claimUpdatedHeadChecksRerun(id, 'sha-updated')).toBe(true);
			expect(await claimUpdatedHeadChecksRerun(id, 'sha-updated')).toBe(false);
			const found = await findUpdatedHeadReviewRun(key);
			expect(found?.checksRerunHeadSha).toBe('sha-updated');
			expect(found?.checksRerunAt).toBeInstanceOf(Date);
		});

		it('claims again once the merge has advanced onto a fresh head', async () => {
			const id = await updatedRun();
			expect(await claimUpdatedHeadChecksRerun(id, 'sha-updated')).toBe(true);

			await updateReviewMergeOutcome(id, {
				status: 'stale-base',
				message: 'advanced again',
				attempt: 0,
				approvedHeadSha: 'sha-updated-2',
				advancedFrom: 'sha-updated',
			});

			expect(await claimUpdatedHeadChecksRerun(id, 'sha-updated-2')).toBe(true);
			expect(await claimUpdatedHeadChecksRerun(id, 'sha-updated-2')).toBe(false);
		});

		it('never claims a head the merge generation does not cover', async () => {
			const id = await updatedRun();

			expect(await claimUpdatedHeadChecksRerun(id, 'sha-other')).toBe(false);
			expect((await findUpdatedHeadReviewRun(key))?.checksRerunHeadSha).toBeNull();
		});

		it('answers whether the re-run was spent on a head', async () => {
			const id = await updatedRun();
			expect(await hasUpdatedHeadChecksRerun(id, 'sha-updated')).toBe(false);

			await claimUpdatedHeadChecksRerun(id, 'sha-updated');

			expect(await hasUpdatedHeadChecksRerun(id, 'sha-updated')).toBe(true);
			expect(await hasUpdatedHeadChecksRerun(id, 'sha-other')).toBe(false);
		});

		it('clears the re-run with the rest of the merge state when the run is retried', async () => {
			const id = await updatedRun();
			await claimUpdatedHeadChecksRerun(id, 'sha-updated');

			await resetRunToRunning(id);

			const [row] = await getDb().select().from(runs).where(eq(runs.id, id));
			expect(row?.reviewMergeChecksRerunHeadSha).toBeNull();
			expect(row?.reviewMergeChecksRerunAt).toBeNull();
		});
	});

	describe('updateReviewMergeOutcome / getPendingReviewMergeFollowUps (issue #278)', () => {
		it('persists the outcome, message, attempt, and approved head', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '90', phase: 'review' });

			const updated = await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'required checks are still pending',
				attempt: 0,
				approvedHeadSha: 'sha-1',
			});

			expect(updated).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeOutcome).toBe('not-ready');
			expect(row?.reviewMergeMessage).toBe('required checks are still pending');
			expect(row?.reviewMergeAttempt).toBe(0);
			expect(row?.reviewMergeApprovedHeadSha).toBe('sha-1');
		});

		it('accepts a later attempt for the same approved head (same generation)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '91', phase: 'review' });
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'first attempt',
				attempt: 0,
				approvedHeadSha: 'sha-1',
			});

			const updated = await updateReviewMergeOutcome(id, {
				status: 'merged',
				message: 'merged on retry',
				attempt: 1,
				approvedHeadSha: 'sha-1',
			});

			expect(updated).toBe(true);
			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeOutcome).toBe('merged');
			expect(row?.reviewMergeAttempt).toBe(1);
		});

		it('rejects a write for a superseded approved-head generation (issue #278 dedup guard)', async () => {
			const id = await createRun({ projectId: PROJECT_ID, taskId: '92', phase: 'review' });
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'first generation',
				attempt: 0,
				approvedHeadSha: 'sha-old',
			});
			// The row moved on to a new approval generation (e.g. a re-run Review),
			// which — like every real retry — resets through `resetRunToRunning`
			// first, clearing the guard column so the new generation can claim it.
			await resetRunToRunning(id);
			await updateReviewMergeOutcome(id, {
				status: 'not-ready',
				message: 'second generation',
				attempt: 0,
				approvedHeadSha: 'sha-new',
			});

			// A stale follow-up from the first generation must not clobber it.
			const stale = await updateReviewMergeOutcome(id, {
				status: 'merged',
				message: 'stale merge from the old generation',
				attempt: 3,
				approvedHeadSha: 'sha-old',
			});

			expect(stale).toBe(false);
			const row = await getRunByIdFromDb(id);
			expect(row?.reviewMergeOutcome).toBe('not-ready');
			expect(row?.reviewMergeMessage).toBe('second generation');
		});

		it('returns false for an unknown run id', async () => {
			expect(
				await updateReviewMergeOutcome('00000000-0000-0000-0000-000000000000', {
					status: 'merged',
					message: 'x',
					attempt: 0,
					approvedHeadSha: 'sha-1',
				}),
			).toBe(false);
		});

		it('lists only review runs whose merge outcome is durably pending (not-ready)', async () => {
			const pending = await createRun({ projectId: PROJECT_ID, taskId: '93', phase: 'review' });
			await updateReviewMergeOutcome(pending, {
				status: 'not-ready',
				message: 'waiting',
				attempt: 1,
				approvedHeadSha: 'sha-1',
			});
			const merged = await createRun({ projectId: PROJECT_ID, taskId: '94', phase: 'review' });
			await updateReviewMergeOutcome(merged, {
				status: 'merged',
				message: 'done',
				attempt: 0,
				approvedHeadSha: 'sha-2',
			});
			await createRun({ projectId: PROJECT_ID, taskId: '95', phase: 'implementation' });

			const rows = await getPendingReviewMergeFollowUps();

			expect(rows.map((r) => r.id)).toEqual([pending]);
		});
	});

	// issue #840 — the run-side half of the item-liveness read model. One row per
	// `(project, repository, task)` over a bounded window, carrying the group's
	// latest run and its aggregates.
	describe('listTaskActivitySince', () => {
		const SINCE = new Date('2026-01-01T00:00:00Z');

		/** A run row at an explicit time, so the grouping is not wall-clock dependent. */
		async function seedActivityRun(input: {
			projectId?: string;
			repository?: string;
			taskId: string;
			phase: string;
			status?: string;
			startedAt: Date;
			completedAt?: Date;
			prNumber?: string;
			producedPrUrl?: string;
			reviewMergeOutcome?: string;
			failureDiagnosis?: FailureDiagnosis;
		}): Promise<string> {
			const rows = await getDb()
				.insert(runs)
				.values({
					projectId: input.projectId ?? PROJECT_ID,
					repository: input.repository ?? REPO,
					taskId: input.taskId,
					phase: input.phase,
					status: input.status ?? 'completed',
					startedAt: input.startedAt,
					completedAt: input.completedAt,
					prNumber: input.prNumber,
					producedPrUrl: input.producedPrUrl,
					reviewMergeOutcome: input.reviewMergeOutcome,
					failureDiagnosis: input.failureDiagnosis,
				})
				.returning({ id: runs.id });
			return rows[0].id;
		}

		// The WIP section reads this off the latest run to tell a Review waiting for CI
		// from one that waits on the operator (issue #1203).
		it('carries the latest run’s own failure-diagnosis kind', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				status: 'failed',
				failureDiagnosis: abandonedReviewDiagnosis({
					kind: 'review-waiting-for-checks',
					waitMinutes: 2,
				}),
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});
			await seedActivityRun({
				taskId: '93',
				phase: 'review',
				status: 'failed',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });
			const byTask = Object.fromEntries(rows.map((row) => [row.taskId, row]));

			expect(byTask['92']?.failureDiagnosisKind).toBe('review-waiting-for-checks');
			expect(byTask['93']?.failureDiagnosisKind).toBeNull();
		});

		it('returns the group’s latest run by completion time, with its aggregates', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});
			const latest = await seedActivityRun({
				taskId: '92',
				phase: 'review',
				prNumber: '92',
				startedAt: new Date('2026-02-02T00:00:00Z'),
				completedAt: new Date('2026-02-02T00:10:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '92',
				runId: latest,
				phase: 'review',
				prNumber: '92',
				liveRunCount: 0,
			});
			expect(rows[0].lastActivityAt).toEqual(new Date('2026-02-02T00:10:00Z'));
		});

		// The merge is a terminal fact of the whole group, so it must survive being
		// hidden behind a later run of the same task id (issue #879) — which is
		// exactly what the `DISTINCT ON` above would do to the column itself.
		it('counts merged runs into mergedRunCount, even behind a later run', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				reviewMergeOutcome: 'merged',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});
			const later = await seedActivityRun({
				taskId: '92',
				phase: 'review',
				status: 'failed',
				startedAt: new Date('2026-02-02T00:00:00Z'),
				completedAt: new Date('2026-02-02T00:10:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			expect(rows).toHaveLength(1);
			expect(rows[0].runId).toBe(later);
			expect(rows[0].reviewMergeOutcome).toBeNull();
			expect(rows[0].mergedRunCount).toBe(1);
		});

		it('leaves mergedRunCount at zero for a non-merged outcome', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				reviewMergeOutcome: 'policy-blocked',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			expect(rows).toHaveLength(1);
			expect(rows[0].mergedRunCount).toBe(0);
		});

		// A `running` row has no `completed_at`, so its `started_at` is the activity
		// time — and it must still be the group's latest.
		it('counts running rows into liveRunCount and dates them by startedAt', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
			});
			const live = await seedActivityRun({
				taskId: '92',
				phase: 'review',
				status: 'running',
				startedAt: new Date('2026-02-03T00:00:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			expect(rows).toHaveLength(1);
			expect(rows[0].runId).toBe(live);
			expect(rows[0].liveRunCount).toBe(1);
			expect(rows[0].lastActivityAt).toEqual(new Date('2026-02-03T00:00:00Z'));
		});

		it('groups separately per task and per repository of one project', async () => {
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});
			await seedActivityRun({
				taskId: '92-ci',
				phase: 'respond-to-ci',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});
			await seedActivityRun({
				taskId: '92',
				phase: 'review',
				repository: 'jkwiecien/other-repo',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			// Sorted on both sides: the read orders by `(project, repository, task)`, so
			// `jkwiecien/other-repo` precedes `jkwiecien/runs-repo` — the assertion is
			// about which groups exist, not about their order.
			expect(rows.map((row) => `${row.repository}/${row.taskId}`).sort()).toEqual(
				[`${REPO}/92`, `${REPO}/92-ci`, 'jkwiecien/other-repo/92'].sort(),
			);
		});

		it('honours the since window', async () => {
			await seedActivityRun({
				taskId: 'ancient',
				phase: 'review',
				startedAt: new Date('2025-12-01T00:00:00Z'),
			});
			await seedActivityRun({
				taskId: 'recent',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});

			const rows = await listTaskActivitySince({ since: SINCE });

			expect(rows.map((row) => row.taskId)).toEqual(['recent']);
		});

		it('honours the accessible-project scope', async () => {
			await seedProject({ id: 'proj-other', repo: 'jkwiecien/other-repo' });
			await seedActivityRun({
				taskId: 'mine',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});
			await seedActivityRun({
				projectId: 'proj-other',
				repository: 'jkwiecien/other-repo',
				taskId: 'theirs',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});

			const scoped = await listTaskActivitySince({ since: SINCE, projectIds: [PROJECT_ID] });
			expect(scoped.map((row) => row.taskId)).toEqual(['mine']);

			const both = await listTaskActivitySince({
				since: SINCE,
				projectIds: [PROJECT_ID, 'proj-other'],
			});
			expect(both).toHaveLength(2);
		});

		// A caller that narrowed to no accessible project must not be widened back
		// to the installation — the distinction `undefined` makes.
		it('answers an empty scope with no rows rather than every project', async () => {
			await seedActivityRun({
				taskId: 'mine',
				phase: 'review',
				startedAt: new Date('2026-02-01T00:00:00Z'),
			});

			expect(await listTaskActivitySince({ since: SINCE, projectIds: [] })).toEqual([]);
			expect(await listTaskActivitySince({ since: SINCE })).toHaveLength(1);
		});

		it('carries the hand-off columns the classification reads', async () => {
			await seedActivityRun({
				taskId: '103',
				phase: 'implementation',
				startedAt: new Date('2026-02-01T00:00:00Z'),
				completedAt: new Date('2026-02-01T00:10:00Z'),
				producedPrUrl: 'https://github.com/acme/widgets/pull/92',
			});
			const reviewRun = await createRun({
				projectId: PROJECT_ID,
				taskId: '92',
				phase: 'review',
				prNumber: '92',
			});
			await updateReviewMergeOutcome(reviewRun, {
				status: 'merged',
				message: 'done',
				attempt: 0,
				approvedHeadSha: 'sha-1',
			});

			const rows = await listTaskActivitySince({ since: SINCE });
			const byTask = Object.fromEntries(rows.map((row) => [row.taskId, row]));

			expect(byTask['103'].producedPrUrl).toBe('https://github.com/acme/widgets/pull/92');
			expect(byTask['92'].reviewMergeOutcome).toBe('merged');
		});
	});

	describe('resolves_run_id (issue #1395)', () => {
		it('links a Resolve problem run to its failed run, which lists its attempts newest first', async () => {
			const failed = await createRun({ projectId: PROJECT_ID, taskId: '1395', phase: 'review' });
			await completeRun(failed, { status: 'failed', error: 'boom' });
			const first = await createRun({
				projectId: PROJECT_ID,
				taskId: '1395',
				phase: 'resolve-problem',
				resolvesRunId: failed,
			});
			await completeRun(first, { status: 'failed', error: 'could not resolve' });
			const second = await createRun({
				projectId: PROJECT_ID,
				taskId: '1395',
				phase: 'resolve-problem',
				resolvesRunId: failed,
			});

			expect((await getRunByIdFromDb(first))?.resolvesRunId).toBe(failed);
			expect((await getRunByIdFromDb(failed))?.resolvesRunId).toBeNull();
			const attempts = await listResolveProblemAttempts(failed);
			expect(attempts.map((attempt) => attempt.id).sort()).toEqual([first, second].sort());
			expect(attempts.find((attempt) => attempt.id === first)).toMatchObject({
				status: 'failed',
				error: 'could not resolve',
			});
			expect(await listResolveProblemAttempts(first)).toEqual([]);
		});

		it('keeps an attempt when its failed run is deleted (ON DELETE SET NULL)', async () => {
			const failed = await createRun({ projectId: PROJECT_ID, taskId: '7', phase: 'review' });
			const attempt = await createRun({
				projectId: PROJECT_ID,
				taskId: '7',
				phase: 'resolve-problem',
				resolvesRunId: failed,
			});

			await getDb().delete(runs).where(eq(runs.id, failed));

			const kept = await getRunByIdFromDb(attempt);
			expect(kept).toBeDefined();
			expect(kept?.resolvesRunId).toBeNull();
		});

		it("leaves Resolve problem runs out of the task's liveness activity", async () => {
			const failed = await createRun({ projectId: PROJECT_ID, taskId: '9', phase: 'review' });
			await completeRun(failed, { status: 'failed', error: 'boom' });
			// A live attempt on the task: it must not read as the task running.
			await createRun({
				projectId: PROJECT_ID,
				taskId: '9',
				phase: 'resolve-problem',
				resolvesRunId: failed,
			});

			const activity = await listTaskActivitySince({ since: new Date(0) });
			expect(activity).toHaveLength(1);
			expect(activity[0]).toMatchObject({
				taskId: '9',
				phase: 'review',
				runId: failed,
				liveRunCount: 0,
			});
		});
	});

	describe('listResolveProblemAttemptsForHolders (issue #1428)', () => {
		it('answers no holders without a query', async () => {
			expect(await listResolveProblemAttemptsForHolders({ anchorRunIds: [], tickets: [] })).toEqual(
				[],
			);
		});

		it('reads the attempts anchored to a holder’s latest run', async () => {
			const anchor = await createRun({ projectId: PROJECT_ID, taskId: '42', phase: 'review' });
			const other = await createRun({ projectId: PROJECT_ID, taskId: '43', phase: 'review' });
			const attempt = await createRun({
				projectId: PROJECT_ID,
				taskId: '42',
				phase: 'resolve-problem',
				resolvesRunId: anchor,
			});
			await completeRun(attempt, { status: 'failed', error: 'could not resolve' });
			await createRun({
				projectId: PROJECT_ID,
				taskId: '43',
				phase: 'resolve-problem',
				resolvesRunId: other,
			});

			const rows = await listResolveProblemAttemptsForHolders({
				anchorRunIds: [anchor],
				tickets: [],
			});
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				id: attempt,
				projectId: PROJECT_ID,
				repository: REPO,
				taskId: '42',
				resolvesRunId: anchor,
				status: 'failed',
				error: 'could not resolve',
			});
		});

		it('reads an unanchored attempt on a never-ran holder only inside its slot', async () => {
			const slotOpenedAt = new Date('2026-11-12T08:00:00.000Z');
			const inside = await createRun({
				projectId: PROJECT_ID,
				taskId: '50',
				phase: 'resolve-problem',
			});
			const before = await createRun({
				projectId: PROJECT_ID,
				taskId: '50',
				phase: 'resolve-problem',
			});
			const otherRepo = await createRun({
				projectId: PROJECT_ID,
				taskId: '50',
				phase: 'resolve-problem',
				repository: OTHER_REPO,
			});
			// Ticket work on the same task is not an attempt.
			const work = await createRun({ projectId: PROJECT_ID, taskId: '50', phase: 'planning' });
			await getDb()
				.update(runs)
				.set({ startedAt: new Date(slotOpenedAt.getTime() + 60_000) })
				.where(inArray(runs.id, [inside, otherRepo, work]));
			await getDb()
				.update(runs)
				.set({ startedAt: new Date(slotOpenedAt.getTime() - 60_000) })
				.where(eq(runs.id, before));

			const rows = await listResolveProblemAttemptsForHolders({
				anchorRunIds: [],
				tickets: [{ projectId: PROJECT_ID, repository: REPO, taskId: '50', since: slotOpenedAt }],
			});
			expect(rows.map((row) => row.id)).toEqual([inside]);
			expect(rows[0]?.resolvesRunId).toBeNull();
		});

		// Issue #1462: the WIP fold tells a hand-off from a resolution by this column.
		it('persists and reads a completed attempt’s Resolve problem outcome', async () => {
			const anchor = await createRun({ projectId: PROJECT_ID, taskId: '70', phase: 'review' });
			const attempt = await createRun({
				projectId: PROJECT_ID,
				taskId: '70',
				phase: 'resolve-problem',
				resolvesRunId: anchor,
			});
			await completeRun(attempt, {
				status: 'completed',
				error: 'Resolve problem handed the failed run to a person — Force re-review PR #7.',
				resolveProblemOutcome: 'handed-off',
			});

			expect((await getRunByIdFromDb(attempt))?.resolveProblemOutcome).toBe('handed-off');
			const rows = await listResolveProblemAttemptsForHolders({
				anchorRunIds: [anchor],
				tickets: [],
			});
			expect(rows[0]).toMatchObject({
				id: attempt,
				status: 'completed',
				resolveProblemOutcome: 'handed-off',
			});

			// A settle that names no outcome leaves the column as it was; a retry clears it.
			await completeRun(attempt, { status: 'completed' });
			expect((await getRunByIdFromDb(attempt))?.resolveProblemOutcome).toBe('handed-off');
			await resetRunToRunning(attempt);
			expect((await getRunByIdFromDb(attempt))?.resolveProblemOutcome).toBeNull();
		});

		it('leaves an anchored attempt out of a never-ran holder’s read', async () => {
			const anchor = await createRun({ projectId: PROJECT_ID, taskId: '60', phase: 'review' });
			await createRun({
				projectId: PROJECT_ID,
				taskId: '60',
				phase: 'resolve-problem',
				resolvesRunId: anchor,
			});
			const rows = await listResolveProblemAttemptsForHolders({
				anchorRunIds: [],
				tickets: [{ projectId: PROJECT_ID, repository: REPO, taskId: '60', since: new Date(0) }],
			});
			expect(rows).toEqual([]);
		});
	});
});
