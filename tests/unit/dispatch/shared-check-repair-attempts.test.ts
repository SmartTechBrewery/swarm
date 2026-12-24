import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger.js', () => ({ logger }));

import type { ProjectConfig } from '@/config/schema.js';
import type {
	SharedCheckRepairAttempt,
	StandingRepairEpisode,
} from '@/db/repositories/sharedCheckFailuresRepository.js';
import {
	MAX_SHARED_CHECK_REPAIR_ATTEMPTS,
	SHARED_CHECK_EPISODE_MAX_AGE_MS,
	sharedCheckRepairMarker,
} from '@/dispatch/shared-check-failure.js';
import {
	classifyRepairState,
	composeRepairsExhaustedReport,
	type FollowUpSharedCheckRepairsInput,
	followUpSharedCheckRepairs,
	pullRequestNumberFromUrl,
	type RepairFollowUpDeps,
	type RepairStateInput,
	SHARED_CHECK_REPAIR_MERGE_GRACE_MS,
} from '@/dispatch/shared-check-repair-attempts.js';
import type { WorkItem } from '@/pm/types.js';
import type { PullRequestDetails } from '@/scm/types.js';
import { createMockProjectConfig, createMockWorkItem } from '../../helpers/factories.js';

const PROJECT = createMockProjectConfig({ autoMerge: true });
const NOW = new Date('2026-11-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

describe('MAX_SHARED_CHECK_REPAIR_ATTEMPTS', () => {
	it('allows the first repair and one retry', () => {
		expect(MAX_SHARED_CHECK_REPAIR_ATTEMPTS).toBe(2);
	});
});

describe('classifyRepairState', () => {
	const base: RepairStateInput = { handoff: null, mergedAt: null, now: NOW };

	it.each<[string, Partial<RepairStateInput>, ReturnType<typeof classifyRepairState>]>([
		['no Implementation run yet', {}, { state: 'in-progress' }],
		[
			'Implementation running',
			{ implementation: { status: 'running', dispatchActive: false } },
			{ state: 'in-progress' },
		],
		[
			'Implementation waiting on a retry',
			{ implementation: { status: 'deferred', dispatchActive: false } },
			{ state: 'in-progress' },
		],
		[
			'Implementation failed with a retry queued',
			{ implementation: { status: 'failed', dispatchActive: true } },
			{ state: 'in-progress' },
		],
		[
			'Implementation settled failed',
			{ implementation: { status: 'failed', dispatchActive: false } },
			{ state: 'failed', reason: 'implementation-failed' },
		],
		[
			'its pull request open and still SWARM’s',
			{ pullRequest: { state: 'open', merged: false } },
			{ state: 'in-progress' },
		],
		[
			'its pull request handed to the operator',
			{ pullRequest: { state: 'open', merged: false }, handoff: 'review-cap' },
			{ state: 'failed', reason: 'review-cap' },
		],
		[
			'its pull request closed unmerged',
			{
				pullRequest: { state: 'closed', merged: false },
				implementation: { status: 'completed', dispatchActive: false },
			},
			{ state: 'failed', reason: 'pull-request-closed' },
		],
		[
			'its pull request merged, merge not yet recorded',
			{ pullRequest: { state: 'closed', merged: true } },
			{ state: 'merged' },
		],
		[
			'its pull request merged inside the grace',
			{
				pullRequest: { state: 'closed', merged: true },
				mergedAt: new Date(NOW.getTime() - SHARED_CHECK_REPAIR_MERGE_GRACE_MS + 1),
			},
			{ state: 'merged' },
		],
		[
			'the episode still standing past the grace after the merge',
			{
				pullRequest: { state: 'closed', merged: true },
				mergedAt: new Date(NOW.getTime() - SHARED_CHECK_REPAIR_MERGE_GRACE_MS),
			},
			{ state: 'failed', reason: 'still-failing-after-merge' },
		],
	])('%s', (_name, overrides, expected) => {
		expect(classifyRepairState({ ...base, ...overrides })).toEqual(expected);
	});
});

describe('pullRequestNumberFromUrl', () => {
	it('reads the trailing number of any provider’s pull-request URL', () => {
		expect(pullRequestNumberFromUrl('https://github.com/acme/app/pull/901')).toBe('901');
		expect(pullRequestNumberFromUrl('https://gitlab.com/acme/app/-/merge_requests/7/')).toBe('7');
		expect(pullRequestNumberFromUrl('https://github.com/acme/app/pulls')).toBeNull();
	});
});

describe('composeRepairsExhaustedReport', () => {
	it('names the check, the cause and each attempt with its card, pull request and outcome', () => {
		const text = composeRepairsExhaustedReport({
			repository: 'acme/app',
			check: 'Verify',
			affected: [
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
			],
			history: [
				attemptRecord({
					attempt: 1,
					taskId: '900',
					prNumber: '901',
					outcome: 'pull-request-closed',
				}),
				attemptRecord({
					attempt: 2,
					taskId: '902',
					prNumber: null,
					outcome: 'implementation-failed',
				}),
			],
		});
		expect(text).toBe(
			'Shared check failure repair exhausted: check Verify fails on approved pull requests in ' +
				"acme/app (#10, #11), and SWARM's CI agent attributed it to the base branch. SWARM tried " +
				'2 repairs and none cleared it: attempt 1 (task 900, PR #901): its pull request was ' +
				'closed without merging; attempt 2 (task 902, no pull request): its Implementation ' +
				'failed. SWARM will not file another repair for this failure. Fix the check on the base ' +
				'branch by hand — SWARM resumes the affected pull requests once the base branch advances ' +
				'and is not red.',
		);
	});
});

function attemptRecord(
	overrides: Partial<SharedCheckRepairAttempt> = {},
): SharedCheckRepairAttempt {
	return {
		attempt: 1,
		workItemId: 'card-900',
		taskId: '900',
		prNumber: null,
		outcome: 'implementation-failed',
		endedAt: NOW.toISOString(),
		...overrides,
	};
}

describe('followUpSharedCheckRepairs', () => {
	const OPENED_AT = new Date(NOW.getTime() - 3 * HOUR);
	function episode(overrides: Partial<StandingRepairEpisode> = {}): StandingRepairEpisode {
		return {
			id: 'episode-1',
			checkName: 'Verify',
			openedAt: OPENED_AT,
			repairWorkItemId: 'card-900',
			repairTaskId: '900',
			repairAttempts: 1,
			repairHistory: [],
			repairMergedAt: null,
			...overrides,
		};
	}

	const REPAIR_CARD = createMockWorkItem({
		id: 'card-902',
		url: `https://github.com/${PROJECT.repo}/issues/902`,
		taskRef: '902',
		taskRepository: PROJECT.repo,
	});
	const findWorkItemByDescriptionMarker = vi.fn(
		async (_marker: string, _repository?: string): Promise<WorkItem | undefined> => undefined,
	);
	const createWorkItem = vi.fn(async (_input: unknown): Promise<WorkItem> => REPAIR_CARD);
	const getPullRequest = vi.fn(
		async (_p: ProjectConfig, n: number, _persona?: string): Promise<PullRequestDetails> => ({
			number: n,
			headBranch: `issue-${n}`,
			headSha: `h${n}`,
			baseBranch: 'main',
			baseSha: 'base',
			mergeable: true,
			authorLogin: null,
			state: 'open',
			merged: false,
		}),
	);

	let deps: {
		[K in keyof RepairFollowUpDeps]: ReturnType<typeof vi.fn> & RepairFollowUpDeps[K];
	};
	let episodes: StandingRepairEpisode[];

	function input(): FollowUpSharedCheckRepairsInput {
		return { project: PROJECT, scm: { getPullRequest }, baseHeadSha: 'base-2' };
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		for (const fn of Object.values(logger)) fn.mockClear();
		getPullRequest.mockClear();
		findWorkItemByDescriptionMarker.mockReset().mockResolvedValue(undefined);
		createWorkItem.mockReset().mockResolvedValue(REPAIR_CARD);
		episodes = [episode()];
		// The real claims are conditional updates: of every caller, one wins.
		let nextClaimed = false;
		let exhaustedClaimed = false;
		deps = {
			listStandingRepairEpisodes: vi.fn(async () => episodes),
			markEpisodeRepairMerged: vi.fn(async () => true),
			claimNextEpisodeRepairAttempt: vi.fn(async () => {
				if (nextClaimed) return false;
				nextClaimed = true;
				return true;
			}),
			claimEpisodeRepairExhaustedReport: vi.fn(
				async (_id: string, failed: SharedCheckRepairAttempt) => {
					if (exhaustedClaimed) return null;
					exhaustedClaimed = true;
					return [attemptRecord({ prNumber: '901', outcome: 'pull-request-closed' }), failed];
				},
			),
			listEpisodeAffectedHeads: vi.fn(async () => [
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
			]),
			getLatestRunForTask: vi.fn(async () => ({ id: 'run-1', status: 'running' })),
			findStoredPullRequestUrl: vi.fn(async () => undefined),
			getActiveDispatchByRunId: vi.fn(async () => undefined),
			findOperatorHandoffKindForPullRequest: vi.fn(async () => undefined),
			getReviewVerdictByHead: vi.fn(async () => undefined),
			createFailedRun: vi.fn(async () => 'run-report'),
			findCiDiagnosisForHead: vi.fn(async () => undefined),
			repairBoard: vi.fn(() => ({ findWorkItemByDescriptionMarker, createWorkItem })),
			recordEpisodeRepair: vi.fn(async () => {}),
			enqueueRepairImplementation: vi.fn(async () => {}),
		} as unknown as typeof deps;
	});

	function implementationFailed(): void {
		deps.getLatestRunForTask.mockResolvedValue({ id: 'run-1', status: 'failed' });
	}

	function deliveredPullRequest(overrides: Partial<PullRequestDetails> = {}): void {
		deps.findStoredPullRequestUrl.mockResolvedValue(`https://github.com/${PROJECT.repo}/pull/901`);
		getPullRequest.mockImplementation(async (_p, n) => ({
			number: n,
			headBranch: `issue-${n}`,
			headSha: `h${n}`,
			baseBranch: 'main',
			baseSha: 'base',
			mergeable: true,
			authorLogin: null,
			state: 'open',
			merged: false,
			...overrides,
		}));
	}

	it('reads the standing repairs of the repository, and nothing else while one is in progress', async () => {
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.listStandingRepairEpisodes).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			new Date(NOW.getTime() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
		);
		expect(deps.getLatestRunForTask).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			'900',
			'implementation',
		);
		expect(getPullRequest).not.toHaveBeenCalled();
		expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();
		expect(deps.claimEpisodeRepairExhaustedReport).not.toHaveBeenCalled();
	});

	it('retries a failed Implementation with a new card that names the previous attempt', async () => {
		implementationFailed();
		await followUpSharedCheckRepairs(input(), deps);

		const failed = attemptRecord({ attempt: 1, taskId: '900', workItemId: 'card-900' });
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith('episode-1', failed);
		expect(findWorkItemByDescriptionMarker).toHaveBeenCalledWith(
			sharedCheckRepairMarker('episode-1', 2),
			PROJECT.repo,
		);
		const card = createWorkItem.mock.calls[0][0] as { title: string; description: string };
		expect(card.title).toBe('Repair check Verify failing on the base branch (attempt 2)');
		expect(card.description).toContain(
			'- attempt 1 (task 900, no pull request): its Implementation failed',
		);
		expect(card.description).toContain('`main` at `base-2`');
		expect(card.description).toContain('- #10 at `h10`');
		expect(deps.recordEpisodeRepair).toHaveBeenCalledWith('episode-1', {
			workItemId: 'card-902',
			taskId: '902',
		});
		expect(deps.enqueueRepairImplementation).toHaveBeenCalledWith(
			PROJECT,
			'card-902',
			'episode-1',
			2,
		);
		expect(deps.createFailedRun).not.toHaveBeenCalled();
	});

	it('does not retry a failed Implementation a dispatch is still due to run', async () => {
		implementationFailed();
		deps.getActiveDispatchByRunId.mockResolvedValue({ id: 'dispatch-1' });
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.getActiveDispatchByRunId).toHaveBeenCalledWith('run-1');
		expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();
	});

	it('retries a repair whose pull request was closed unmerged, naming the pull request', async () => {
		deliveredPullRequest({ state: 'closed' });
		await followUpSharedCheckRepairs(input(), deps);
		expect(getPullRequest).toHaveBeenCalledWith(PROJECT, 901, 'reviewer');
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith(
			'episode-1',
			attemptRecord({ prNumber: '901', outcome: 'pull-request-closed' }),
		);
	});

	it.each([
		['the Respond-to-CI fix cap', 'ci-fix-attempts-exhausted', 'ci-fix-cap'],
		[
			'an approved head whose checks stayed red',
			'approved-head-needs-operator',
			'approved-head-handed-off',
		],
	] as const)('treats an open pull request handed off by %s as failed', async (_name, kind, outcome) => {
		deliveredPullRequest();
		deps.findOperatorHandoffKindForPullRequest.mockResolvedValue(kind);
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.findOperatorHandoffKindForPullRequest).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			'901',
			['ci-fix-attempts-exhausted', 'approved-head-needs-operator'],
		);
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith(
			'episode-1',
			attemptRecord({ prNumber: '901', outcome }),
		);
	});

	it('treats an open pull request stopped at the review cap as failed', async () => {
		deliveredPullRequest();
		deps.getReviewVerdictByHead.mockResolvedValue({
			ordinal: 3,
			state: 'submitted',
			verdict: 'request-changes',
			headSha: 'h901',
		});
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.getReviewVerdictByHead).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			'901',
			'h901',
		);
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith(
			'episode-1',
			attemptRecord({ prNumber: '901', outcome: 'review-cap' }),
		);
	});

	it('leaves an open pull request below the review cap alone', async () => {
		deliveredPullRequest();
		deps.getReviewVerdictByHead.mockResolvedValue({
			ordinal: 1,
			state: 'submitted',
			verdict: 'request-changes',
			headSha: 'h901',
		});
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();
	});

	it('records a merge the first time it is seen, and waits out the grace', async () => {
		deliveredPullRequest({ state: 'closed', merged: true });
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.markEpisodeRepairMerged).toHaveBeenCalledWith('episode-1', '900');
		expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();

		deps.markEpisodeRepairMerged.mockClear();
		episodes = [episode({ repairMergedAt: new Date(NOW.getTime() - HOUR) })];
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.markEpisodeRepairMerged).not.toHaveBeenCalled();
		expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();
	});

	it('retries when the episode still stands past the grace after the merge', async () => {
		deliveredPullRequest({ state: 'closed', merged: true });
		episodes = [
			episode({ repairMergedAt: new Date(NOW.getTime() - SHARED_CHECK_REPAIR_MERGE_GRACE_MS) }),
		];
		await followUpSharedCheckRepairs(input(), deps);
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith(
			'episode-1',
			attemptRecord({ prNumber: '901', outcome: 'still-failing-after-merge' }),
		);
	});

	it('files nothing for the caller that loses the next-attempt claim', async () => {
		implementationFailed();
		deps.claimNextEpisodeRepairAttempt.mockResolvedValue(false);
		await followUpSharedCheckRepairs(input(), deps);
		expect(createWorkItem).not.toHaveBeenCalled();
		expect(deps.enqueueRepairImplementation).not.toHaveBeenCalled();
	});

	it('logs a failed card creation after winning the claim, and does not throw', async () => {
		implementationFailed();
		createWorkItem.mockRejectedValue(new Error('board down'));
		await expect(followUpSharedCheckRepairs(input(), deps)).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith(
			'shared check repair: could not follow up the repair',
			expect.objectContaining({ error: expect.stringContaining('board down') }),
		);
	});

	describe('once attempts run out', () => {
		beforeEach(() => {
			episodes = [
				episode({
					repairAttempts: MAX_SHARED_CHECK_REPAIR_ATTEMPTS,
					repairTaskId: '902',
					repairWorkItemId: 'card-902',
					repairHistory: [attemptRecord({ prNumber: '901', outcome: 'pull-request-closed' })],
				}),
			];
			implementationFailed();
		});

		it('files no further card and writes one report naming every attempt', async () => {
			await followUpSharedCheckRepairs(input(), deps);

			expect(deps.claimNextEpisodeRepairAttempt).not.toHaveBeenCalled();
			expect(createWorkItem).not.toHaveBeenCalled();
			const last = attemptRecord({ attempt: 2, taskId: '902', workItemId: 'card-902' });
			expect(deps.claimEpisodeRepairExhaustedReport).toHaveBeenCalledWith('episode-1', last);
			expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
			const run = deps.createFailedRun.mock.calls[0][0] as {
				taskId: string;
				phase: string;
				prNumber: string;
				error: string;
				failureDiagnosis: { kind: string; message: string };
			};
			expect(run).toMatchObject({ taskId: '10-ci', phase: 'respond-to-ci', prNumber: '10' });
			expect(run.failureDiagnosis.kind).toBe('shared-check-repair-exhausted');
			expect(run.failureDiagnosis.message).toContain('all 2 repair attempts');
			expect(run.error).toContain('check Verify');
			expect(run.error).toContain('attributed it to the base branch');
			expect(run.error).toContain(
				'attempt 1 (task 900, PR #901): its pull request was closed without merging',
			);
			expect(run.error).toContain(
				'attempt 2 (task 902, no pull request): its Implementation failed',
			);
			expect(logger.error).toHaveBeenCalledWith(
				'shared check repair: every permitted repair attempt failed',
				expect.objectContaining({ episodeId: 'episode-1', check: 'Verify' }),
			);
		});

		it('reports once when concurrent passes judge the same failure', async () => {
			await Promise.all([
				followUpSharedCheckRepairs(input(), deps),
				followUpSharedCheckRepairs(input(), deps),
				followUpSharedCheckRepairs(input(), deps),
			]);
			expect(deps.claimEpisodeRepairExhaustedReport).toHaveBeenCalledTimes(3);
			expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
		});

		it('anchors the report on the last repair task when no affected head can be read', async () => {
			deps.listEpisodeAffectedHeads.mockRejectedValue(new Error('db down'));
			await followUpSharedCheckRepairs(input(), deps);
			expect(deps.createFailedRun).toHaveBeenCalledWith(
				expect.objectContaining({ taskId: '902', phase: 'implementation' }),
			);
		});
	});

	it('retries once when concurrent passes judge the same failure', async () => {
		implementationFailed();
		await Promise.all([
			followUpSharedCheckRepairs(input(), deps),
			followUpSharedCheckRepairs(input(), deps),
		]);
		expect(createWorkItem).toHaveBeenCalledTimes(1);
	});

	it('follows up each episode on its own past a provider read that throws', async () => {
		episodes = [
			episode({ id: 'episode-1', repairTaskId: '900' }),
			episode({ id: 'episode-2', repairTaskId: '905' }),
		];
		deps.findStoredPullRequestUrl.mockImplementation(async (_p, _r, taskId) =>
			taskId === '900' ? `https://github.com/${PROJECT.repo}/pull/901` : undefined,
		);
		getPullRequest.mockRejectedValue(new Error('provider unreachable'));
		implementationFailed();
		await expect(followUpSharedCheckRepairs(input(), deps)).resolves.toBeUndefined();
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledTimes(1);
		expect(deps.claimNextEpisodeRepairAttempt).toHaveBeenCalledWith(
			'episode-2',
			expect.objectContaining({ taskId: '905' }),
		);
	});

	it('resolves rather than rejecting when the repairs cannot be read', async () => {
		deps.listStandingRepairEpisodes.mockRejectedValue(new Error('db down'));
		await expect(followUpSharedCheckRepairs(input(), deps)).resolves.toBeUndefined();
		expect(logger.warn).toHaveBeenCalledWith(
			'shared check repair: could not read the active repairs',
			expect.objectContaining({ error: expect.stringContaining('db down') }),
		);
	});
});
