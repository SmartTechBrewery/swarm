import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger.js', () => ({ logger }));

import type { ProjectConfig } from '@/config/schema.js';
import type {
	CheckFailureObservation,
	SharedCheckFailureEpisode,
	StandingSharedCheckFailureEpisode,
} from '@/db/repositories/sharedCheckFailuresRepository.js';
import {
	composeRepairBrief,
	type DiagnosedHead,
	describeRepairAttempt,
	MAX_SHARED_CHECK_PROBES,
	MAX_SHARED_CHECK_REPAIR_ATTEMPTS,
	MAX_SPACED_RERUNS,
	type NoteAdjudicatedCheckFailuresInput,
	nextSpacedRerunDue,
	noteAdjudicatedCheckFailures,
	REPAIR_BRIEF_TESTS_MAX,
	REPAIR_NEVER_WEAKEN_RULE,
	type ResumeAffectedHead,
	type ResumeSharedCheckFailuresInput,
	repairWarranted,
	resumeSharedCheckFailures,
	SHARED_CHECK_EPISODE_MAX_AGE_MS,
	SHARED_CHECK_WINDOW_MS,
	SHARED_DIAGNOSIS_EXCERPT_MAX,
	SHARED_DIAGNOSIS_TESTS_MAX,
	type SharedCheckFailureDeps,
	type SharedCheckResumeDeps,
	SPACED_RERUN_OFFSETS_MS,
	sharedCheckCandidates,
	sharedCheckRepairMarker,
	spacedRerunStep,
	summarizeNoRepairCause,
	summarizeSharedDiagnoses,
	summarizeSharedRunners,
} from '@/dispatch/shared-check-failure.js';
import { PullRequestOperatorUnavailableError } from '@/identity/pull-request-operator.js';
import type { WorkItem } from '@/pm/types.js';
import type { CiDiagnosis } from '@/scm/ci-diagnosis.js';
import type {
	AggregateCheckStatus,
	CheckAttemptRunner,
	PullRequestDetails,
	RerunFailedChecksOutcome,
} from '@/scm/types.js';
import type { MergeResumeResult } from '@/worker/merge-automation.js';
import { createMockProjectConfig, createMockWorkItem } from '../../helpers/factories.js';

const PROJECT = createMockProjectConfig({ autoMerge: true });
const NOW = new Date('2026-11-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function observation(
	prNumber: string,
	headSha: string,
	agoMs = 0,
	checkName = 'Verify',
): CheckFailureObservation {
	return { checkName, prNumber, headSha, observedAt: new Date(NOW.getTime() - agoMs) };
}

function diagnosis(overrides: Partial<CiDiagnosis> = {}): CiDiagnosis {
	return {
		headSha: 'h10',
		cause: 'base-branch',
		summary: 'The base branch fails the same test.',
		failingTests: [],
		...overrides,
	};
}

function pullRequest(overrides: Partial<PullRequestDetails> = {}): PullRequestDetails {
	return {
		number: 1,
		headBranch: 'b',
		headSha: 'h',
		baseBranch: 'main',
		baseSha: 'base',
		mergeable: true,
		authorLogin: null,
		state: 'open',
		...overrides,
	} as PullRequestDetails;
}

describe('sharedCheckCandidates', () => {
	const current = { prNumber: '10', headSha: 'h10' };

	it('finds nothing for a pull request failing on its own', () => {
		expect(sharedCheckCandidates([observation('10', 'h10')], current, ['Verify']).size).toBe(0);
	});

	it('names the other pull request failing the same check', () => {
		const found = sharedCheckCandidates(
			[observation('10', 'h10'), observation('11', 'h11')],
			current,
			['Verify'],
		);
		expect(found.get('Verify')).toEqual([{ prNumber: '11', headSha: 'h11' }]);
	});

	it('counts two heads of the same pull request once — and never as a second one', () => {
		expect(
			sharedCheckCandidates([observation('10', 'old'), observation('10', 'h10')], current, [
				'Verify',
			]).size,
		).toBe(0);
		const found = sharedCheckCandidates(
			[observation('11', 'old', HOUR), observation('11', 'new')],
			current,
			['Verify'],
		);
		expect(found.get('Verify')).toEqual([{ prNumber: '11', headSha: 'new' }]);
	});

	it('does not mix checks', () => {
		expect(
			sharedCheckCandidates([observation('11', 'h11', 0, 'lint')], current, ['Verify']).size,
		).toBe(0);
	});
});

describe('noteAdjudicatedCheckFailures', () => {
	const EPISODE: SharedCheckFailureEpisode = {
		id: 'episode-1',
		checkName: 'Verify',
		openedAt: NOW,
		reportedAt: null,
		failureSignature: null,
	};
	let deps: {
		[K in keyof SharedCheckFailureDeps]: ReturnType<typeof vi.fn> & SharedCheckFailureDeps[K];
	};
	const getPullRequest = vi.fn(async (_p: ProjectConfig, n: number) =>
		pullRequest({ number: n, headSha: `h${n}` }),
	);
	const describeFailedCheckAttempts = vi.fn(
		async (_p: ProjectConfig, _ref: string): Promise<CheckAttemptRunner[]> => [],
	);
	const getBranchHead = vi.fn(async (_p: ProjectConfig, _branch: string, _persona?: string) =>
		Promise.resolve<string | null>('base-1'),
	);
	const REPAIR_CARD = createMockWorkItem({
		id: 'card-repair',
		url: `https://github.com/${PROJECT.repo}/issues/900`,
		taskRef: '900',
		taskRepository: PROJECT.repo,
	});
	const findWorkItemByDescriptionMarker = vi.fn(
		async (_marker: string, _repository?: string): Promise<WorkItem | undefined> => undefined,
	);
	const createWorkItem = vi.fn(async (_input: unknown): Promise<WorkItem> => REPAIR_CARD);

	function input(
		overrides: Partial<NoteAdjudicatedCheckFailuresInput> = {},
	): NoteAdjudicatedCheckFailuresInput {
		return {
			project: PROJECT,
			scm: { getPullRequest, describeFailedCheckAttempts, getBranchHead },
			prNumber: '10',
			headSha: 'h10',
			failedChecks: ['Verify'],
			...overrides,
		};
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		logger.info.mockClear();
		logger.error.mockClear();
		getPullRequest.mockClear();
		describeFailedCheckAttempts.mockReset();
		describeFailedCheckAttempts.mockResolvedValue([]);
		getBranchHead.mockReset();
		getBranchHead.mockResolvedValue('base-1');
		deps = {
			recordCheckFailureObservations: vi.fn(async () => {}),
			listRecentCheckFailureObservations: vi.fn(async () => [
				observation('10', 'h10'),
				observation('11', 'h11'),
			]),
			findRerunPassedResolutions: vi.fn(async () => new Map<string, Date>()),
			findStandingEpisodes: vi.fn(async () => []),
			openEpisode: vi.fn(async () => ({ episode: EPISODE, created: true })),
			claimEpisodeReport: vi.fn(async () => true),
			stampEpisodeBaseHead: vi.fn(async () => true),
			createFailedRun: vi.fn(async () => 'run-report'),
			findCiDiagnosisForHead: vi.fn(async () => undefined),
			findStandingEpisodeRepairTasks: vi.fn(async () => []),
			findTaskIdForPrBranch: vi.fn(async () => undefined),
			claimEpisodeRepair: vi.fn(async () => true),
			recordEpisodeRepair: vi.fn(async () => {}),
			repairBoard: vi.fn(() => ({ findWorkItemByDescriptionMarker, createWorkItem })),
			enqueueRepairImplementation: vi.fn(async () => {}),
			getApprovedHeadSlot: vi.fn(async () => ({
				checksRerunAt: null,
				checksRerunAttempts: 1,
				operatorNotifiedAt: null,
				adjudicatedFailure: null,
				failureChangeRoutedAt: null,
			})),
		} as unknown as typeof deps;
		findWorkItemByDescriptionMarker.mockReset();
		findWorkItemByDescriptionMarker.mockResolvedValue(undefined);
		createWorkItem.mockReset();
		createWorkItem.mockResolvedValue(REPAIR_CARD);
	});

	it('records the sighting and stays per-head for a pull request failing on its own', async () => {
		deps.listRecentCheckFailureObservations.mockResolvedValue([observation('10', 'h10')]);
		const shared = await noteAdjudicatedCheckFailures(input(), deps);
		expect(shared.size).toBe(0);
		expect(deps.recordCheckFailureObservations).toHaveBeenCalledWith(
			{ projectId: PROJECT.id, repository: PROJECT.repo, prNumber: '10', headSha: 'h10' },
			['Verify'],
		);
		expect(deps.listRecentCheckFailureObservations).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			['Verify'],
			new Date(NOW.getTime() - SHARED_CHECK_WINDOW_MS),
		);
		expect(getPullRequest).not.toHaveBeenCalled();
		expect(deps.openEpisode).not.toHaveBeenCalled();
		expect(deps.createFailedRun).not.toHaveBeenCalled();
	});

	it('opens one episode and reports it once, naming the check and every pull request', async () => {
		const shared = await noteAdjudicatedCheckFailures(
			input({ jobPayload: { type: 'scm' } as never }),
			deps,
		);
		expect([...shared]).toEqual(['Verify']);
		expect(getPullRequest).toHaveBeenCalledWith(PROJECT, 11);
		expect(deps.openEpisode).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			'Verify',
			new Date(NOW.getTime() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
			null,
		);
		expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
		const run = deps.createFailedRun.mock.calls[0][0] as {
			taskId: string;
			phase: string;
			prNumber: string;
			error: string;
			jobPayload: unknown;
			failureDiagnosis: { kind: string; message: string; episodeId?: string };
		};
		expect(run).toMatchObject({ taskId: '10-ci', phase: 'respond-to-ci', prNumber: '10' });
		expect(run.jobPayload).toEqual({ type: 'scm' });
		expect(run.failureDiagnosis.kind).toBe('shared-check-failure');
		// The link the dashboard reads the episode's repair through (issue #1493).
		expect(run.failureDiagnosis.episodeId).toBe(EPISODE.id);
		expect(run.failureDiagnosis.message).toContain('#10, #11');
		expect(run.error).toContain('check Verify fails on 2 approved pull requests');
		expect(run.error).toContain('#10 (h10), #11 (h11)');
		expect(run.error).not.toContain('ran on');
		expect(logger.error).toHaveBeenCalledWith(
			'shared check failure: one check fails on several approved pull requests',
			expect.objectContaining({
				check: 'Verify',
				pullRequests: [
					{ prNumber: '10', headSha: 'h10' },
					{ prNumber: '11', headSha: 'h11' },
				],
			}),
		);
	});

	it('records the base head a new episode opened against (issue #1471)', async () => {
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(getBranchHead).toHaveBeenCalledWith(PROJECT, PROJECT.baseBranch, 'reviewer');
		expect(deps.stampEpisodeBaseHead).toHaveBeenCalledWith('episode-1', 'base-1');
	});

	it('does not stamp an episode another caller opened', async () => {
		deps.openEpisode.mockResolvedValue({ episode: EPISODE, created: false });
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(getBranchHead).not.toHaveBeenCalled();
		expect(deps.stampEpisodeBaseHead).not.toHaveBeenCalled();
	});

	it('still opens and reports the episode when the base head cannot be read', async () => {
		getBranchHead.mockRejectedValue(new Error('provider down'));
		const shared = await noteAdjudicatedCheckFailures(input(), deps);
		expect([...shared]).toEqual(['Verify']);
		expect(deps.stampEpisodeBaseHead).not.toHaveBeenCalled();
		expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
	});

	it('names the runners where the provider reports them', async () => {
		describeFailedCheckAttempts.mockImplementation(async (_p, ref) => [
			{ check: 'Verify', attempt: 1, runner: 'm5_pro_sm_1' },
			{ check: 'lint', attempt: 1, runner: 'other' },
			...(ref === 'h11' ? [{ check: 'Verify', attempt: 2, runner: 'm5_pro_sm_1' }] : []),
		]);
		await noteAdjudicatedCheckFailures(input(), deps);
		const run = deps.createFailedRun.mock.calls[0][0] as { error: string };
		expect(run.error).toContain(
			'The failed attempts ran on: #10: attempt 1 `m5_pro_sm_1`; #11: attempt 1 `m5_pro_sm_1`, attempt 2 `m5_pro_sm_1`.',
		);
		expect(run.error).toContain('All 3 failed attempts ran on one runner, `m5_pro_sm_1`.');
	});

	it('leaves the report unchanged when no head has a diagnosis (issue #1488)', async () => {
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(deps.findCiDiagnosisForHead).toHaveBeenCalledWith(PROJECT.id, PROJECT.repo, '10', 'h10');
		expect(deps.findCiDiagnosisForHead).toHaveBeenCalledWith(PROJECT.id, PROJECT.repo, '11', 'h11');
		const run = deps.createFailedRun.mock.calls[0][0] as { error: string };
		expect(run.error).toBe(
			`Shared check failure: check Verify fails on 2 approved pull requests in ${PROJECT.repo} ` +
				"at once: #10 (h10), #11 (h11). SWARM's CI agent judged it unrelated to each of them, " +
				'so SWARM reported it once here and stopped re-running it and notifying on those pull ' +
				"requests. SWARM's CI agent named no cause, so SWARM files no code repair. What SWARM " +
				"tried: 2 check re-runs across the affected pull requests, and its CI agent's diagnosis " +
				'on 0 of 2 pull requests. Fix or de-flake the check on the base branch, or re-run a pull ' +
				"request's checks by hand — SWARM merges an approved head once its checks pass.",
		);
	});

	it("states the CI agent's diagnosis in the report (issue #1488)", async () => {
		deps.findCiDiagnosisForHead.mockImplementation(async (_p, _r, prNumber, headSha) =>
			diagnosis({ headSha, failingTests: [`tests/unit/${prNumber}.test.ts`] }),
		);
		await noteAdjudicatedCheckFailures(input(), deps);
		const run = deps.createFailedRun.mock.calls[0][0] as { error: string };
		expect(run.error).toContain(
			"SWARM's CI agent attributed it to the base branch on each of 2 pull requests. " +
				'Failing tests: tests/unit/10.test.ts, tests/unit/11.test.ts. ' +
				'Its diagnosis on #10: "The base branch fails the same test." Fix or de-flake',
		);
		expect(logger.error).toHaveBeenCalledWith(
			'shared check failure: one check fails on several approved pull requests',
			expect.objectContaining({ diagnoses: expect.stringContaining('the base branch') }),
		);
	});

	it('still reports when a diagnosis read throws', async () => {
		deps.findCiDiagnosisForHead.mockRejectedValueOnce(new Error('db down'));
		deps.findCiDiagnosisForHead.mockResolvedValueOnce(diagnosis({ headSha: 'h11' }));
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
		const run = deps.createFailedRun.mock.calls[0][0] as { error: string };
		expect(run.error).toContain('attributed it to the base branch on one pull request.');
		expect(run.error).toContain('Its diagnosis on #11:');
	});

	it('still reports when a runner read throws', async () => {
		describeFailedCheckAttempts.mockRejectedValue(new Error('provider down'));
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
	});

	it.each([
		['closed', pullRequest({ state: 'closed', headSha: 'h11' })],
		['moved to a new head', pullRequest({ headSha: 'newer' })],
	])('does not count another pull request that is %s', async (_name, pr) => {
		getPullRequest.mockResolvedValueOnce(pr);
		expect((await noteAdjudicatedCheckFailures(input(), deps)).size).toBe(0);
		expect(deps.openEpisode).not.toHaveBeenCalled();
	});

	it('does not count another pull request it cannot read (fail closed)', async () => {
		getPullRequest.mockRejectedValueOnce(new Error('502'));
		expect((await noteAdjudicatedCheckFailures(input(), deps)).size).toBe(0);
		expect(deps.openEpisode).not.toHaveBeenCalled();
	});

	it('reads at most the probe cap of other pull requests', async () => {
		deps.listRecentCheckFailureObservations.mockResolvedValue(
			Array.from({ length: MAX_SHARED_CHECK_PROBES + 5 }, (_, i) =>
				observation(String(100 + i), `h${100 + i}`, i),
			),
		);
		await noteAdjudicatedCheckFailures(input(), deps);
		expect(getPullRequest).toHaveBeenCalledTimes(MAX_SHARED_CHECK_PROBES);
	});

	it('writes nothing for the caller that loses the report claim', async () => {
		deps.claimEpisodeReport.mockResolvedValueOnce(true).mockResolvedValue(false);
		const first = await noteAdjudicatedCheckFailures(input(), deps);
		const second = await noteAdjudicatedCheckFailures(
			input({ prNumber: '11', headSha: 'h11' }),
			deps,
		);
		expect([...first]).toEqual(['Verify']);
		expect([...second]).toEqual(['Verify']);
		expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
	});

	it('joins a standing episode without probing or reporting again', async () => {
		deps.findStandingEpisodes.mockResolvedValue([EPISODE]);
		const shared = await noteAdjudicatedCheckFailures(
			input({ prNumber: '12', headSha: 'h12' }),
			deps,
		);
		expect([...shared]).toEqual(['Verify']);
		expect(deps.findStandingEpisodes).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			['Verify'],
			new Date(NOW.getTime() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
		);
		expect(deps.listRecentCheckFailureObservations).not.toHaveBeenCalled();
		expect(getPullRequest).not.toHaveBeenCalled();
		expect(deps.openEpisode).not.toHaveBeenCalled();
		expect(deps.createFailedRun).not.toHaveBeenCalled();
	});

	describe('after a rerun-passed resolution (issue #1491)', () => {
		it('a head red on a check whose episode was just resolved rerun-passed does not reopen an episode from sightings that predate the resolution', async () => {
			// #11 was sighted 2 h ago; the episode it fed resolved rerun-passed 1 h ago.
			deps.listRecentCheckFailureObservations.mockResolvedValue([
				observation('10', 'h10'),
				observation('11', 'h11', 2 * HOUR),
			]);
			deps.findRerunPassedResolutions.mockResolvedValue(
				new Map([['Verify', new Date(NOW.getTime() - HOUR)]]),
			);
			const shared = await noteAdjudicatedCheckFailures(input(), deps);
			expect(deps.findRerunPassedResolutions).toHaveBeenCalledWith(
				PROJECT.id,
				PROJECT.repo,
				['Verify'],
				new Date(NOW.getTime() - SHARED_CHECK_WINDOW_MS),
			);
			expect(shared.size).toBe(0);
			expect(getPullRequest).not.toHaveBeenCalled();
			expect(deps.openEpisode).not.toHaveBeenCalled();
			expect(deps.createFailedRun).not.toHaveBeenCalled();
		});

		it('still opens an episode from sightings made after the resolution', async () => {
			deps.listRecentCheckFailureObservations.mockResolvedValue([
				observation('10', 'h10'),
				observation('11', 'h11', 10 * 60 * 1000),
			]);
			deps.findRerunPassedResolutions.mockResolvedValue(
				new Map([['Verify', new Date(NOW.getTime() - HOUR)]]),
			);
			const shared = await noteAdjudicatedCheckFailures(input(), deps);
			expect(shared).toEqual(new Set(['Verify']));
			expect(deps.openEpisode).toHaveBeenCalledTimes(1);
		});

		it('leaves the sightings of another check alone', async () => {
			deps.listRecentCheckFailureObservations.mockResolvedValue([
				observation('10', 'h10'),
				observation('11', 'h11', 2 * HOUR),
			]);
			deps.findRerunPassedResolutions.mockResolvedValue(
				new Map([['lint', new Date(NOW.getTime() - HOUR)]]),
			);
			const shared = await noteAdjudicatedCheckFailures(input(), deps);
			expect(shared).toEqual(new Set(['Verify']));
		});
	});

	describe('failure signature (issue #1492)', () => {
		const SIGNED: SharedCheckFailureEpisode = {
			...EPISODE,
			failureSignature: [{ check: 'Verify', attempt: 1, failedStep: 'Run unit tests' }],
		};
		const failingIn = (failedStep?: string | null, attempt = 1): CheckAttemptRunner[] => [
			{
				check: 'Verify',
				attempt,
				runner: 'r1',
				...(failedStep === undefined ? {} : { failedStep }),
			},
			{ check: 'lint', attempt: 1, runner: 'r1', failedStep: 'Lint' },
		];

		it('stamps the opening head’s signature of the check on a new episode', async () => {
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run unit tests', 2));
			await noteAdjudicatedCheckFailures(input(), deps);
			expect(deps.openEpisode).toHaveBeenCalledWith(
				PROJECT.id,
				PROJECT.repo,
				'Verify',
				new Date(NOW.getTime() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
				[{ check: 'Verify', attempt: 2, failedStep: 'Run unit tests' }],
			);
		});

		it('absorbs a head failing the same step, whatever its attempt', async () => {
			deps.findStandingEpisodes.mockResolvedValue([SIGNED]);
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run unit tests', 3));
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect([...shared]).toEqual(['Verify']);
			expect(describeFailedCheckAttempts).toHaveBeenCalledWith(PROJECT, 'h12');
			expect(deps.recordCheckFailureObservations).toHaveBeenCalledWith(
				expect.objectContaining({ prNumber: '12', headSha: 'h12' }),
				['Verify'],
			);
		});

		it('does not absorb or record a head failing a different step — it is judged per head', async () => {
			deps.findStandingEpisodes.mockResolvedValue([SIGNED]);
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run integration tests', 1));
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect(shared.size).toBe(0);
			expect(deps.recordCheckFailureObservations).not.toHaveBeenCalled();
			expect(deps.listRecentCheckFailureObservations).not.toHaveBeenCalled();
			expect(deps.openEpisode).not.toHaveBeenCalled();
			expect(deps.createFailedRun).not.toHaveBeenCalled();
			expect(logger.info).toHaveBeenCalledWith(
				'shared check failure: this head fails the check differently — judging it per head',
				expect.objectContaining({
					prNumber: '12',
					check: 'Verify',
					headFailure: [{ check: 'Verify', attempt: 1, failedStep: 'Run integration tests' }],
				}),
			);
		});

		it('keeps judging the head’s other checks when only one fails differently', async () => {
			deps.findStandingEpisodes.mockResolvedValue([SIGNED]);
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run integration tests'));
			deps.listRecentCheckFailureObservations.mockResolvedValue([
				observation('12', 'h12', 0, 'lint'),
				observation('11', 'h11', 0, 'lint'),
			]);
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12', failedChecks: ['Verify', 'lint'] }),
				deps,
			);
			expect([...shared]).toEqual(['lint']);
			expect(deps.recordCheckFailureObservations).toHaveBeenCalledWith(
				expect.objectContaining({ prNumber: '12' }),
				['lint'],
			);
			expect(deps.openEpisode).toHaveBeenCalledWith(
				PROJECT.id,
				PROJECT.repo,
				'lint',
				expect.any(Date),
				[{ check: 'lint', attempt: 1, failedStep: 'Lint' }],
			);
		});

		it('absorbs a head failing a concrete step when the episode opened on a lost runner', async () => {
			deps.findStandingEpisodes.mockResolvedValue([
				{ ...EPISODE, failureSignature: [{ check: 'Verify', attempt: 1, failedStep: null }] },
			]);
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run unit tests', 1));
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect([...shared]).toEqual(['Verify']);
			expect(deps.recordCheckFailureObservations).toHaveBeenCalledWith(
				expect.objectContaining({ prNumber: '12', headSha: 'h12' }),
				['Verify'],
			);
		});

		it('absorbs as before when the episode has no signature, without reading the head', async () => {
			deps.findStandingEpisodes.mockResolvedValue([EPISODE]);
			describeFailedCheckAttempts.mockResolvedValue(failingIn('Run integration tests'));
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect([...shared]).toEqual(['Verify']);
			expect(describeFailedCheckAttempts).not.toHaveBeenCalled();
		});

		it.each([
			['reports no steps', async () => failingIn(undefined)],
			['reports no failed step (a lost runner)', async () => failingIn(null, 2)],
			[
				'cannot be read',
				async (): Promise<CheckAttemptRunner[]> => {
					throw new Error('provider down');
				},
			],
		])('absorbs as before when the head’s attempt %s', async (_name, read) => {
			deps.findStandingEpisodes.mockResolvedValue([SIGNED]);
			describeFailedCheckAttempts.mockImplementation(read);
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect([...shared]).toEqual(['Verify']);
		});
	});

	it('answers only the checks that are shared', async () => {
		deps.listRecentCheckFailureObservations.mockResolvedValue([
			observation('10', 'h10'),
			observation('11', 'h11'),
			observation('10', 'h10', 0, 'lint'),
		]);
		const shared = await noteAdjudicatedCheckFailures(
			input({ failedChecks: ['Verify', 'lint'] }),
			deps,
		);
		expect([...shared]).toEqual(['Verify']);
	});

	it('does nothing for a head that names no failing check', async () => {
		expect((await noteAdjudicatedCheckFailures(input({ failedChecks: [] }), deps)).size).toBe(0);
		expect(deps.recordCheckFailureObservations).not.toHaveBeenCalled();
	});

	describe('base-branch repair (issue #1489)', () => {
		function blameBase(): void {
			deps.findCiDiagnosisForHead.mockImplementation(async (_p, _r, prNumber, headSha) =>
				diagnosis({ headSha, failingTests: [`tests/unit/${prNumber}.test.ts`] }),
			);
		}

		it('files one repair card and starts its Implementation when the base branch is blamed', async () => {
			blameBase();
			const shared = await noteAdjudicatedCheckFailures(input(), deps);
			expect([...shared]).toEqual(['Verify']);
			expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
			expect(deps.claimEpisodeRepair).toHaveBeenCalledWith('episode-1');
			expect(findWorkItemByDescriptionMarker).toHaveBeenCalledWith(
				sharedCheckRepairMarker('episode-1'),
				PROJECT.repo,
			);
			expect(createWorkItem).toHaveBeenCalledTimes(1);
			const card = createWorkItem.mock.calls[0][0] as {
				title: string;
				description: string;
				status: string;
				labels: string[];
				repository: string;
			};
			expect(card).toMatchObject({ status: 'todo', labels: ['swarm'], repository: PROJECT.repo });
			expect(card.description).toContain('tests/unit/10.test.ts');
			expect(card.description).toContain('tests/unit/11.test.ts');
			expect(card.description).toContain(REPAIR_NEVER_WEAKEN_RULE);
			expect(card.description).toContain('base-1');
			expect(card.description).toContain(sharedCheckRepairMarker('episode-1'));
			expect(deps.recordEpisodeRepair).toHaveBeenCalledWith('episode-1', {
				workItemId: 'card-repair',
				taskId: '900',
			});
			expect(deps.enqueueRepairImplementation).toHaveBeenCalledWith(
				PROJECT,
				'card-repair',
				'episode-1',
				1,
			);
			// A repair is warranted, so the report carries no no-repair sentence.
			expect((deps.createFailedRun.mock.calls[0][0] as { error: string }).error).not.toContain(
				'files no code repair',
			);
			expect(deps.getApprovedHeadSlot).not.toHaveBeenCalled();
		});

		it.each([
			['no head has a diagnosis', [], "SWARM's CI agent named no cause"],
			[
				'the CI environment is blamed',
				['base-branch', 'environment'],
				"The cause is outside the code: SWARM's CI agent attributed it to the CI environment " +
					'(a runner, the network or credentials), so SWARM files no code repair.',
			],
			[
				'only flaky or pull-request causes are stated',
				['flaky', 'pull-request'],
				"SWARM's CI agent did not attribute it to the base branch",
			],
		] as const)('files no repair when %s, and says why in the report (issue #1490)', async (_name, causes, why) => {
			deps.findCiDiagnosisForHead.mockImplementation(async (_p, _r, prNumber, headSha) => {
				const cause = causes[Number(prNumber) - 10];
				return cause ? diagnosis({ headSha, cause }) : undefined;
			});
			await noteAdjudicatedCheckFailures(input(), deps);
			expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
			const { error } = deps.createFailedRun.mock.calls[0][0] as { error: string };
			expect(error).toContain(why);
			expect(error).toContain(
				'What SWARM tried: 2 check re-runs across the affected pull requests',
			);
			expect(deps.getApprovedHeadSlot).toHaveBeenCalledWith({
				projectId: PROJECT.id,
				repository: PROJECT.repo,
				prNumber: '11',
				headSha: 'h11',
			});
			expect(deps.claimEpisodeRepair).not.toHaveBeenCalled();
			expect(createWorkItem).not.toHaveBeenCalled();
			expect(deps.enqueueRepairImplementation).not.toHaveBeenCalled();
		});

		it('files nothing for the caller that loses the repair claim', async () => {
			blameBase();
			deps.claimEpisodeRepair.mockResolvedValue(false);
			await noteAdjudicatedCheckFailures(input(), deps);
			expect(createWorkItem).not.toHaveBeenCalled();
			expect(deps.enqueueRepairImplementation).not.toHaveBeenCalled();
		});

		it('adopts a card an earlier attempt already filed instead of creating another', async () => {
			blameBase();
			findWorkItemByDescriptionMarker.mockResolvedValue(REPAIR_CARD);
			await noteAdjudicatedCheckFailures(input(), deps);
			expect(createWorkItem).not.toHaveBeenCalled();
			expect(deps.recordEpisodeRepair).toHaveBeenCalledWith('episode-1', {
				workItemId: 'card-repair',
				taskId: '900',
			});
			expect(deps.enqueueRepairImplementation).toHaveBeenCalledTimes(1);
		});

		it('logs a failed card creation and still writes the report', async () => {
			blameBase();
			createWorkItem.mockRejectedValue(new Error('board down'));
			const shared = await noteAdjudicatedCheckFailures(input(), deps);
			expect([...shared]).toEqual(['Verify']);
			expect(deps.createFailedRun).toHaveBeenCalledTimes(1);
			expect(deps.recordEpisodeRepair).not.toHaveBeenCalled();
			expect(logger.error).toHaveBeenCalledWith(
				'shared check failure: could not start the base-branch repair',
				expect.objectContaining({ episodeId: 'episode-1', error: 'board down' }),
			);
		});

		it('does not start a card that names no task in the repository', async () => {
			blameBase();
			createWorkItem.mockResolvedValue(
				createMockWorkItem({ id: 'draft', taskRef: undefined, taskRepository: undefined }),
			);
			await noteAdjudicatedCheckFailures(input(), deps);
			expect(deps.recordEpisodeRepair).not.toHaveBeenCalled();
			expect(deps.enqueueRepairImplementation).not.toHaveBeenCalled();
		});

		it("never records or absorbs the repair's own pull request into the episode it repairs", async () => {
			deps.findStandingEpisodeRepairTasks.mockResolvedValue([
				{ checkName: 'Verify', repairTaskId: '900' },
			]);
			deps.findStandingEpisodes.mockResolvedValue([EPISODE]);
			getPullRequest.mockResolvedValueOnce(
				pullRequest({ number: 20, headSha: 'h20', headBranch: 'issue-900' }),
			);
			deps.findTaskIdForPrBranch.mockResolvedValue('900');
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '20', headSha: 'h20' }),
				deps,
			);
			expect(shared.size).toBe(0);
			expect(deps.findTaskIdForPrBranch).toHaveBeenCalledWith(PROJECT, 'issue-900');
			expect(deps.recordCheckFailureObservations).not.toHaveBeenCalled();
			expect(deps.findStandingEpisodes).not.toHaveBeenCalled();
		});

		it('still absorbs another pull request while a repair stands, and its other checks', async () => {
			deps.findStandingEpisodeRepairTasks.mockResolvedValue([
				{ checkName: 'Verify', repairTaskId: '900' },
			]);
			deps.findStandingEpisodes.mockResolvedValue([EPISODE]);
			getPullRequest.mockResolvedValueOnce(
				pullRequest({ number: 12, headSha: 'h12', headBranch: 'issue-500' }),
			);
			deps.findTaskIdForPrBranch.mockResolvedValue('500');
			const shared = await noteAdjudicatedCheckFailures(
				input({ prNumber: '12', headSha: 'h12' }),
				deps,
			);
			expect([...shared]).toEqual(['Verify']);
			expect(deps.recordCheckFailureObservations).toHaveBeenCalledWith(
				expect.objectContaining({ prNumber: '12' }),
				['Verify'],
			);
		});

		it('reads no pull request when no repair stands', async () => {
			deps.findStandingEpisodes.mockResolvedValue([EPISODE]);
			await noteAdjudicatedCheckFailures(input({ prNumber: '12', headSha: 'h12' }), deps);
			expect(getPullRequest).not.toHaveBeenCalled();
			expect(deps.findTaskIdForPrBranch).not.toHaveBeenCalled();
		});
	});
});

describe('repairWarranted', () => {
	it('wants a base-branch cause and no environment cause', () => {
		expect(repairWarranted([diagnosis({ cause: 'base-branch' })])).toBe(true);
		expect(repairWarranted([diagnosis({ cause: 'base-branch' }), diagnosis({ cause: null })])).toBe(
			true,
		);
		expect(
			repairWarranted([diagnosis({ cause: 'base-branch' }), diagnosis({ cause: 'flaky' })]),
		).toBe(true);
		expect(
			repairWarranted([diagnosis({ cause: 'base-branch' }), diagnosis({ cause: 'environment' })]),
		).toBe(false);
		expect(repairWarranted([diagnosis({ cause: 'flaky' })])).toBe(false);
		expect(repairWarranted([])).toBe(false);
	});
});

describe('summarizeNoRepairCause (issue #1490)', () => {
	const affected = [
		{ prNumber: '10', headSha: 'h10' },
		{ prNumber: '11', headSha: 'h11' },
	];

	it('counts only the re-runs it could read, and the heads with a diagnosis', () => {
		const text = summarizeNoRepairCause(
			[{ head: affected[0], diagnosis: diagnosis({ cause: 'environment' }) }],
			affected,
			new Map([['10', 1]]),
		);
		expect(text).toBe(
			"The cause is outside the code: SWARM's CI agent attributed it to the CI environment " +
				'(a runner, the network or credentials), so SWARM files no code repair. What SWARM ' +
				"tried: 1 check re-run across the affected pull requests, and its CI agent's diagnosis " +
				'on 1 of 2 pull requests.',
		);
	});

	it('says so when no re-run could be counted, and when no cause was named', () => {
		const text = summarizeNoRepairCause(
			[{ head: affected[0], diagnosis: diagnosis({ cause: null }) }],
			affected,
			new Map(),
		);
		expect(text).toContain("SWARM's CI agent named no cause");
		expect(text).toContain('What SWARM tried: no check re-run it could count');
	});
});

describe('composeRepairBrief', () => {
	const affected = [
		{ prNumber: '10', headSha: 'h10' },
		{ prNumber: '11', headSha: 'h11' },
	];

	it('names the check, the tests, each pull request, the base head and the never-weaken rule', () => {
		const diagnosed: DiagnosedHead[] = [
			{ head: affected[0], diagnosis: diagnosis({ failingTests: ['a.test.ts', 'b.test.ts'] }) },
		];
		const { title, description } = composeRepairBrief({
			repository: 'acme/app',
			baseBranch: 'main',
			baseHeadSha: 'base-1',
			check: 'Verify',
			affected,
			diagnosed,
			episodeId: 'episode-1',
		});
		expect(title).toContain('Verify');
		expect(description).toContain('**Check:** `Verify`');
		expect(description).toContain('`main` at `base-1`');
		expect(description).toContain('- `a.test.ts`');
		expect(description).toContain('- `b.test.ts`');
		expect(description).toContain(
			'- #10 at `h10` — attributed to the base branch: "The base branch fails the same test."',
		);
		expect(description).toContain('- #11 at `h11` — no diagnosis recorded');
		expect(description).toContain(
			'never skip, delete, `.only`/`.skip`, loosen assertions or raise timeouts merely to pass',
		);
		expect(description).toContain(sharedCheckRepairMarker('episode-1'));
	});

	it('caps the tests, and says so when none were named or the base head is unknown', () => {
		const many = Array.from({ length: REPAIR_BRIEF_TESTS_MAX + 3 }, (_, i) => `t${i}`);
		const capped = composeRepairBrief({
			repository: 'acme/app',
			baseBranch: 'main',
			baseHeadSha: null,
			check: 'Verify',
			affected,
			diagnosed: [{ head: affected[0], diagnosis: diagnosis({ failingTests: many }) }],
			episodeId: 'e',
		}).description;
		expect(capped).toContain('…and 3 more');
		expect(capped).toContain('its head could not be read');
		const none = composeRepairBrief({
			repository: 'acme/app',
			baseBranch: 'main',
			baseHeadSha: 'b',
			check: 'Verify',
			affected,
			diagnosed: [],
			episodeId: 'e',
		}).description;
		expect(none).toContain('None named');
	});
	it('titles a retry with its attempt and names each previous attempt (issue #1490)', () => {
		const failed = {
			attempt: 1,
			workItemId: 'card-900',
			taskId: '900',
			prNumber: '901',
			outcome: 'pull-request-closed' as const,
			endedAt: NOW.toISOString(),
		};
		const { title, description } = composeRepairBrief({
			repository: 'acme/app',
			baseBranch: 'main',
			baseHeadSha: 'base-2',
			check: 'Verify',
			affected,
			diagnosed: [],
			episodeId: 'episode-1',
			attempt: 2,
			previousAttempts: [failed],
		});
		expect(title).toBe('Repair check Verify failing on the base branch (attempt 2)');
		expect(description).toContain(
			`**Previous attempts** (this is attempt 2 of at most ${MAX_SHARED_CHECK_REPAIR_ATTEMPTS}`,
		);
		expect(description).toContain(
			'- attempt 1 (task 900, PR #901): its pull request was closed without merging',
		);
		expect(description).toContain(sharedCheckRepairMarker('episode-1', 2));
		expect(description).not.toContain(sharedCheckRepairMarker('episode-1'));
		expect(sharedCheckRepairMarker('episode-1', 2)).not.toBe(sharedCheckRepairMarker('episode-1'));
	});

	it('names an attempt that delivered no pull request', () => {
		expect(
			describeRepairAttempt({
				attempt: 2,
				workItemId: 'c',
				taskId: '902',
				prNumber: null,
				outcome: 'implementation-failed',
				endedAt: NOW.toISOString(),
			}),
		).toBe('attempt 2 (task 902, no pull request): its Implementation failed');
	});
});

describe('summarizeSharedRunners', () => {
	it('is null when no attempt names a runner', () => {
		expect(
			summarizeSharedRunners([
				{
					head: { prNumber: '10', headSha: 'h10' },
					attempts: [{ check: 'Verify', attempt: 1, runner: null }],
				},
			]),
		).toBeNull();
	});

	it('does not claim one runner when the attempts ran on several', () => {
		const summary = summarizeSharedRunners([
			{
				head: { prNumber: '10', headSha: 'h10' },
				attempts: [{ check: 'Verify', attempt: 1, runner: 'a' }],
			},
			{
				head: { prNumber: '11', headSha: 'h11' },
				attempts: [{ check: 'Verify', attempt: 1, runner: 'b' }],
			},
		]);
		expect(summary).toBe('The failed attempts ran on: #10: attempt 1 `a`; #11: attempt 1 `b`.');
	});
});

describe('summarizeSharedDiagnoses', () => {
	const head10 = { prNumber: '10', headSha: 'h10' };
	const head11 = { prNumber: '11', headSha: 'h11' };

	it('is null when no head has a diagnosis', () => {
		expect(summarizeSharedDiagnoses([])).toBeNull();
	});

	it('lists the causes per pull request when they disagree, skipping a head with none', () => {
		const summary = summarizeSharedDiagnoses([
			{ head: head10, diagnosis: diagnosis({ cause: 'environment' }) },
			{ head: head11, diagnosis: diagnosis({ headSha: 'h11', cause: 'flaky' }) },
			{ head: { prNumber: '12', headSha: 'h12' }, diagnosis: diagnosis({ cause: null }) },
		]);
		expect(summary).toContain(
			"SWARM's CI agent attributed it differently per pull request: #10: environment; #11: flaky.",
		);
	});

	it('states no cause when none was named, but still quotes the diagnosis', () => {
		const summary = summarizeSharedDiagnoses([
			{ head: head10, diagnosis: diagnosis({ cause: null, summary: 'No idea.' }) },
		]);
		expect(summary).toBe('Its diagnosis on #10: "No idea."');
	});

	it('deduplicates and caps the failing tests', () => {
		const many = Array.from({ length: SHARED_DIAGNOSIS_TESTS_MAX + 3 }, (_, i) => `t${i}`);
		const summary = summarizeSharedDiagnoses([
			{ head: head10, diagnosis: diagnosis({ failingTests: ['t0', 't1'] }) },
			{ head: head11, diagnosis: diagnosis({ failingTests: many }) },
		]);
		expect(summary).toContain(
			`Failing tests: ${many.slice(0, SHARED_DIAGNOSIS_TESTS_MAX).join(', ')} and 3 more.`,
		);
	});

	it("truncates the first head's explanation", () => {
		const summary = summarizeSharedDiagnoses([
			{ head: head10, diagnosis: diagnosis({ summary: 'y'.repeat(2000) }) },
		]) as string;
		const quoted = summary.slice(summary.indexOf('"') + 1, -1);
		expect(quoted).toHaveLength(SHARED_DIAGNOSIS_EXCERPT_MAX);
		expect(quoted.endsWith('…')).toBe(true);
	});
});

describe('resumeSharedCheckFailures', () => {
	const OPENED_AT = new Date(NOW.getTime() - 2 * HOUR);
	function standing(
		overrides: Partial<StandingSharedCheckFailureEpisode> = {},
	): StandingSharedCheckFailureEpisode {
		return {
			id: 'episode-1',
			checkName: 'Verify',
			openedAt: OPENED_AT,
			reportedAt: OPENED_AT,
			failureSignature: null,
			baseHeadSha: 'base-1',
			// Not yet due for a spaced re-run unless a test says so (issue #1491).
			rerunCount: MAX_SPACED_RERUNS,
			lastRerunAt: null,
			rerunHeadSha: null,
			rerunPrNumber: null,
			lastRerunResult: null,
			...overrides,
		};
	}

	let deps: {
		[K in keyof SharedCheckResumeDeps]: ReturnType<typeof vi.fn> & SharedCheckResumeDeps[K];
	};
	const getPullRequest = vi.fn(async (_p: ProjectConfig, n: number, _persona?: string) =>
		pullRequest({ number: n, headSha: `h${n}` }),
	);
	// The real resume is deduplicated on `merge-resume:<episodeId>:<reviewRunId>`.
	const resumedHeads = new Set<string>();
	const resumeMerge = vi.fn(async (head: ResumeAffectedHead): Promise<MergeResumeResult> => {
		const key = `${head.episodeId}:${head.prNumber}`;
		if (resumedHeads.has(key)) return 'already-resumed';
		resumedHeads.add(key);
		return 'resumed';
	});
	const getAggregateCheckStatus = vi.fn(
		async (_p: ProjectConfig, _ref: string, _persona?: string): Promise<AggregateCheckStatus> => ({
			totalCount: 1,
			checkRuns: [{ name: 'Verify', status: 'completed', conclusion: 'success' }],
		}),
	);
	const rerunFailedChecks = vi.fn(
		async (
			_p: ProjectConfig,
			_ref: string,
			_persona?: string,
		): Promise<RerunFailedChecksOutcome> => ({
			status: 'requested',
			checks: ['Verify'],
		}),
	);

	function input(
		overrides: Partial<ResumeSharedCheckFailuresInput> = {},
	): ResumeSharedCheckFailuresInput {
		return {
			project: PROJECT,
			scm: { getPullRequest, getAggregateCheckStatus, rerunFailedChecks },
			baseHeadSha: 'base-2',
			baseRed: false,
			resumeMerge,
			...overrides,
		};
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		logger.warn.mockClear();
		getPullRequest.mockClear();
		getAggregateCheckStatus.mockClear();
		rerunFailedChecks.mockClear();
		resumeMerge.mockClear();
		resumedHeads.clear();
		const resolved = new Set<string>();
		// The real claim is a conditional append to `rerun_passed_heads`: one winner per head.
		const rerunPassedHeads = new Set<string>();
		deps = {
			// A resolved episode no longer stands (`resolved_at IS NULL`).
			listStandingEpisodesForRepository: vi.fn(async () =>
				[standing()].filter((episode) => !resolved.has(episode.id)),
			),
			stampEpisodeBaseHead: vi.fn(async () => true),
			// The real update is conditional on `resolved_at IS NULL`: one winner.
			resolveEpisode: vi.fn(async (id: string) => {
				if (resolved.has(id)) return false;
				resolved.add(id);
				return true;
			}),
			listEpisodeAffectedHeads: vi.fn(async () => [
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
			]),
			getApprovedHeadSlot: vi.fn(async () => ({
				checksRerunAt: null,
				checksRerunAttempts: 0,
				operatorNotifiedAt: null,
			})),
			claimEpisodeRerun: vi.fn(async () => true),
			releaseEpisodeRerun: vi.fn(async () => undefined),
			recordEpisodeRerunResult: vi.fn(async () => true),
			claimEpisodeRerunPassedHead: vi.fn(
				async (id: string, head: { prNumber: string; headSha: string }) => {
					const key = `${id}:${head.prNumber}:${head.headSha}`;
					if (rerunPassedHeads.has(key)) return false;
					rerunPassedHeads.add(key);
					return true;
				},
			),
			releaseEpisodeRerunPassedHead: vi.fn(
				async (id: string, head: { prNumber: string; headSha: string }) => {
					rerunPassedHeads.delete(`${id}:${head.prNumber}:${head.headSha}`);
				},
			),
			runAsPullRequestOperator: vi.fn(async (_project, _prNumber, fn) =>
				fn({ workerId: 'worker-1', workerName: 'mbp' }),
			),
			releaseReviewDispatch: vi.fn(async () => undefined),
		} as unknown as typeof deps;
	});

	it('does nothing while the base head is the one the episode opened against', async () => {
		await resumeSharedCheckFailures(input({ baseHeadSha: 'base-1' }), deps);
		expect(deps.listStandingEpisodesForRepository).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			new Date(NOW.getTime() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
		);
		expect(deps.resolveEpisode).not.toHaveBeenCalled();
		expect(resumeMerge).not.toHaveBeenCalled();
		expect(rerunFailedChecks).not.toHaveBeenCalled();
	});

	it('resumes each affected pull request once and then resolves the episode when the base advanced green', async () => {
		await resumeSharedCheckFailures(input(), deps);
		expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
		expect(resumeMerge.mock.invocationCallOrder.at(-1)).toBeLessThan(
			deps.resolveEpisode.mock.invocationCallOrder[0] ?? 0,
		);
		expect(deps.listEpisodeAffectedHeads).toHaveBeenCalledWith(
			PROJECT.id,
			PROJECT.repo,
			'Verify',
			new Date(OPENED_AT.getTime() - SHARED_CHECK_WINDOW_MS),
		);
		expect(getPullRequest).toHaveBeenCalledWith(PROJECT, 10, 'reviewer');
		expect(resumeMerge).toHaveBeenCalledTimes(2);
		expect(resumeMerge).toHaveBeenCalledWith({
			prNumber: '10',
			headSha: 'h10',
			episodeId: 'episode-1',
			project: PROJECT,
		});
		expect(resumeMerge).toHaveBeenCalledWith(
			expect.objectContaining({ prNumber: '11', headSha: 'h11' }),
		);

		// A later pass no longer sees the resolved episode and resumes nothing.
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(2);
		expect(deps.resolveEpisode).toHaveBeenCalledTimes(1);
	});

	it('settles a head already resumed by another pass and still resolves', async () => {
		resumedHeads.add('episode-1:10');
		await resumeSharedCheckFailures(input(), deps);
		await expect(resumeMerge.mock.results[0]?.value).resolves.toBe('already-resumed');
		expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
	});

	it('leaves the episode standing when the base moved on but is red', async () => {
		await resumeSharedCheckFailures(input({ baseRed: true }), deps);
		expect(deps.resolveEpisode).not.toHaveBeenCalled();
		expect(resumeMerge).not.toHaveBeenCalled();
	});

	it('stamps an episode that has no base head yet and resumes nothing', async () => {
		deps.listStandingEpisodesForRepository.mockResolvedValue([standing({ baseHeadSha: null })]);
		await resumeSharedCheckFailures(input(), deps);
		expect(deps.stampEpisodeBaseHead).toHaveBeenCalledWith('episode-1', 'base-2');
		expect(deps.resolveEpisode).not.toHaveBeenCalled();
		expect(resumeMerge).not.toHaveBeenCalled();
	});

	it.each([
		['closed', pullRequest({ state: 'closed', headSha: 'h10' })],
		['moved to a new head', pullRequest({ headSha: 'newer' })],
	])('skips an affected pull request that is %s', async (_name, pr) => {
		getPullRequest.mockResolvedValueOnce(pr);
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(1);
		expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '11' }));
	});

	it('skips a head SWARM already handed to the operator', async () => {
		deps.getApprovedHeadSlot.mockResolvedValueOnce({
			checksRerunAt: null,
			checksRerunAttempts: 3,
			operatorNotifiedAt: NOW,
		});
		await resumeSharedCheckFailures(input(), deps);
		expect(deps.getApprovedHeadSlot).toHaveBeenCalledWith({
			projectId: PROJECT.id,
			repository: PROJECT.repo,
			prNumber: '10',
			headSha: 'h10',
		});
		expect(resumeMerge).toHaveBeenCalledTimes(1);
		expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '11' }));
	});

	it('resumes the readable head, keeps the episode standing past a failed read, and finishes next pass', async () => {
		getPullRequest.mockRejectedValueOnce(new Error('502'));
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(1);
		expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '11' }));
		expect(logger.warn).toHaveBeenCalledWith(
			'shared check failure: could not resume an affected pull request',
			expect.objectContaining({ prNumber: '10' }),
		);
		expect(deps.resolveEpisode).not.toHaveBeenCalled();

		// The read is healthy again: the remaining head is resumed, the other one is
		// already resumed (dedup), and the episode is resolved.
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(3);
		expect(resumeMerge).toHaveBeenNthCalledWith(2, expect.objectContaining({ prNumber: '10' }));
		expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
	});

	it('keeps the episode standing when the affected heads cannot be read, and resumes them next pass', async () => {
		deps.listEpisodeAffectedHeads.mockRejectedValueOnce(new Error('db down'));
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).not.toHaveBeenCalled();
		expect(deps.resolveEpisode).not.toHaveBeenCalled();

		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(2);
		expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
	});

	it.each([
		'failed',
		'dispatch-active',
	] as const)('keeps the episode standing when a resume answers %s', async (result) => {
		resumeMerge.mockResolvedValueOnce(result);
		await resumeSharedCheckFailures(input(), deps);
		expect(resumeMerge).toHaveBeenCalledTimes(2);
		expect(deps.resolveEpisode).not.toHaveBeenCalled();
		expect(logger.warn).toHaveBeenCalledWith(
			'shared check failure: affected pull request not resumed this pass',
			expect.objectContaining({ prNumber: '10', result }),
		);
	});

	it.each([
		'auto-merge-off',
		'no-stopped-approval',
	] as const)('counts a resume answering %s as settled', async (result) => {
		resumeMerge.mockResolvedValueOnce(result);
		await resumeSharedCheckFailures(input(), deps);
		expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
	});

	it('handles each episode on its own and never throws', async () => {
		deps.listStandingEpisodesForRepository.mockResolvedValue([
			standing({ id: 'broken' }),
			standing({ id: 'episode-2', checkName: 'lint' }),
		]);
		deps.resolveEpisode.mockRejectedValueOnce(new Error('db down'));
		await expect(resumeSharedCheckFailures(input(), deps)).resolves.toBeUndefined();
		expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ episodeId: 'episode-2' }));
	});

	it('resolves rather than rejecting when the episodes cannot be read', async () => {
		deps.listStandingEpisodesForRepository.mockRejectedValue(new Error('db down'));
		await expect(resumeSharedCheckFailures(input(), deps)).resolves.toBeUndefined();
		expect(resumeMerge).not.toHaveBeenCalled();
	});

	describe('spaced re-runs (issue #1491)', () => {
		// The base has not moved: the pass is about the spaced re-runs alone.
		const sameBase = () => input({ baseHeadSha: 'base-1' });
		const due = (overrides: Partial<StandingSharedCheckFailureEpisode> = {}) =>
			standing({ rerunCount: 0, ...overrides });
		const awaiting = (overrides: Partial<StandingSharedCheckFailureEpisode> = {}) =>
			standing({
				rerunCount: 1,
				lastRerunAt: new Date(NOW.getTime() - 10 * 60 * 1000),
				rerunPrNumber: '10',
				rerunHeadSha: 'h10',
				lastRerunResult: null,
				...overrides,
			});
		const red = (): AggregateCheckStatus => ({
			totalCount: 2,
			checkRuns: [
				{ name: 'Verify', status: 'completed', conclusion: 'failure' },
				{ name: 'lint', status: 'completed', conclusion: 'success' },
			],
		});

		it('requests the due re-run once, on the newest affected head, as its operator', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.claimEpisodeRerun).toHaveBeenCalledWith('episode-1', 0, {
				prNumber: '10',
				headSha: 'h10',
			});
			expect(deps.runAsPullRequestOperator).toHaveBeenCalledWith(
				PROJECT,
				'10',
				expect.any(Function),
			);
			expect(rerunFailedChecks).toHaveBeenCalledTimes(1);
			expect(rerunFailedChecks).toHaveBeenCalledWith(PROJECT, 'h10', 'implementer');
			// So the green re-run's own `checks` event re-arms the merge rather than dropping.
			expect(deps.releaseReviewDispatch).toHaveBeenCalledWith(expect.stringContaining('h10'));
			expect(deps.claimEpisodeRerun.mock.invocationCallOrder[0]).toBeLessThan(
				rerunFailedChecks.mock.invocationCallOrder[0] ?? 0,
			);
			expect(deps.releaseEpisodeRerun).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
			expect(resumeMerge).not.toHaveBeenCalled();
		});

		it('requests nothing when another pass claimed the attempt', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			deps.claimEpisodeRerun.mockResolvedValueOnce(false);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(rerunFailedChecks).not.toHaveBeenCalled();
		});

		it('skips a closed, moved or operator-owned head for the next newest one', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			deps.listEpisodeAffectedHeads.mockResolvedValue([
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
				{ prNumber: '12', headSha: 'h12' },
				{ prNumber: '13', headSha: 'h13' },
			]);
			getPullRequest
				.mockResolvedValueOnce(pullRequest({ state: 'closed', headSha: 'h10' }))
				.mockResolvedValueOnce(pullRequest({ headSha: 'newer' }));
			deps.getApprovedHeadSlot.mockResolvedValueOnce({
				checksRerunAt: null,
				checksRerunAttempts: 3,
				operatorNotifiedAt: NOW,
			});
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.claimEpisodeRerun).toHaveBeenCalledWith('episode-1', 0, {
				prNumber: '13',
				headSha: 'h13',
			});
		});

		it('claims nothing when no affected head qualifies', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			getPullRequest
				.mockResolvedValueOnce(pullRequest({ state: 'closed', headSha: 'h10' }))
				.mockRejectedValueOnce(new Error('502'));
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.claimEpisodeRerun).not.toHaveBeenCalled();
			expect(rerunFailedChecks).not.toHaveBeenCalled();
		});

		it('hands the claim back on a provider error, so the next pass retries', async () => {
			const episode = due();
			deps.listStandingEpisodesForRepository.mockResolvedValue([episode]);
			rerunFailedChecks.mockResolvedValueOnce({ status: 'provider-error', message: '502' });
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseEpisodeRerun).toHaveBeenCalledWith(episode);
			expect(deps.releaseReviewDispatch).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledWith(
				'shared check failure: could not request the spaced re-run — retrying next pass',
				expect.objectContaining({ episodeId: 'episode-1', prNumber: '10' }),
			);
		});

		it('hands the claim back when the provider throws', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			rerunFailedChecks.mockRejectedValueOnce(new Error('boom'));
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseEpisodeRerun).toHaveBeenCalledTimes(1);
		});

		it.each([
			['nothing-to-rerun', async () => ({ status: 'nothing-to-rerun' }) as const],
			['unsupported', async () => ({ status: 'unsupported', message: 'no API' }) as const],
		])('keeps the attempt spent when the provider answers %s', async (_name, answer) => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			rerunFailedChecks.mockImplementationOnce(answer);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseEpisodeRerun).not.toHaveBeenCalled();
			expect(deps.releaseReviewDispatch).not.toHaveBeenCalled();
		});

		it('keeps the attempt spent when there is no operator to re-run as', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			deps.runAsPullRequestOperator.mockRejectedValueOnce(
				new PullRequestOperatorUnavailableError('no worker'),
			);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseEpisodeRerun).not.toHaveBeenCalled();
		});

		it('requests nothing before the next one is due', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([
				due({ openedAt: new Date(NOW.getTime() - 30 * 60 * 1000) }),
			]);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.claimEpisodeRerun).not.toHaveBeenCalled();
		});

		it('reads nothing while the requested re-run is still settling', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([
				awaiting({ lastRerunAt: new Date(NOW.getTime() - 30_000) }),
			]);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(getAggregateCheckStatus).not.toHaveBeenCalled();
			expect(deps.claimEpisodeRerun).not.toHaveBeenCalled();
		});

		it('resumes the re-run head, re-runs the check on every other affected head, and resolves rerun-passed', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(getAggregateCheckStatus).toHaveBeenCalledWith(PROJECT, 'h10', 'reviewer');
			// The re-run head is green: merge automation's resume.
			expect(resumeMerge).toHaveBeenCalledTimes(1);
			expect(resumeMerge).toHaveBeenCalledWith({
				prNumber: '10',
				headSha: 'h10',
				episodeId: 'episode-1',
				project: PROJECT,
			});
			// The other head is still red on an unmoved base: its check is re-run too,
			// as its operator, and its claim released so its green event re-arms it.
			expect(deps.runAsPullRequestOperator).toHaveBeenCalledWith(
				PROJECT,
				'11',
				expect.any(Function),
			);
			expect(rerunFailedChecks).toHaveBeenCalledTimes(1);
			expect(rerunFailedChecks).toHaveBeenCalledWith(PROJECT, 'h11', 'implementer');
			expect(deps.releaseReviewDispatch).toHaveBeenCalledTimes(1);
			expect(deps.releaseReviewDispatch).toHaveBeenCalledWith(expect.stringContaining('h11'));
			expect(deps.recordEpisodeRerunResult).toHaveBeenCalledWith('episode-1', 1, 'passed');
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
			expect(rerunFailedChecks.mock.invocationCallOrder.at(-1)).toBeLessThan(
				deps.resolveEpisode.mock.invocationCallOrder[0] ?? 0,
			);
			expect(deps.claimEpisodeRerun).not.toHaveBeenCalled();
		});

		it('on rerun-passed, re-runs the episode check on every other affected head still open on its sighted head', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			deps.listEpisodeAffectedHeads.mockResolvedValue([
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
				{ prNumber: '12', headSha: 'h12' },
				{ prNumber: '13', headSha: 'h13' },
				{ prNumber: '14', headSha: 'h14' },
			]);
			getPullRequest.mockImplementation(async (_p: ProjectConfig, n: number) =>
				n === 11
					? pullRequest({ state: 'closed', headSha: 'h11' })
					: n === 12
						? pullRequest({ headSha: 'newer' })
						: pullRequest({ number: n, headSha: `h${n}` }),
			);
			deps.getApprovedHeadSlot.mockImplementation(async (key: { prNumber: string }) => ({
				checksRerunAt: null,
				checksRerunAttempts: key.prNumber === '13' ? 3 : 0,
				operatorNotifiedAt: key.prNumber === '13' ? NOW : null,
			}));
			try {
				await resumeSharedCheckFailures(sameBase(), deps);
			} finally {
				getPullRequest.mockImplementation(async (_p: ProjectConfig, n: number) =>
					pullRequest({ number: n, headSha: `h${n}` }),
				);
			}
			// Not the representative (#10), not closed (#11), moved (#12) or operator-owned (#13).
			expect(rerunFailedChecks).toHaveBeenCalledTimes(1);
			expect(rerunFailedChecks).toHaveBeenCalledWith(PROJECT, 'h14', 'implementer');
			expect(resumeMerge).toHaveBeenCalledTimes(1);
			expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '10' }));
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('a provider error re-running a non-representative head leaves the verdict awaited for the next pass', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			rerunFailedChecks.mockResolvedValueOnce({ status: 'provider-error', message: '502' });
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseReviewDispatch).not.toHaveBeenCalled();
			expect(deps.recordEpisodeRerunResult).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledWith(
				'shared check failure: could not re-run the check on an affected head — retrying next pass',
				expect.objectContaining({ episodeId: 'episode-1', prNumber: '11' }),
			);

			expect(deps.releaseEpisodeRerunPassedHead).toHaveBeenCalledWith('episode-1', {
				prNumber: '11',
				headSha: 'h11',
			});

			await resumeSharedCheckFailures(sameBase(), deps);
			expect(rerunFailedChecks).toHaveBeenCalledTimes(2);
			expect(deps.releaseReviewDispatch).toHaveBeenCalledWith(expect.stringContaining('h11'));
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('a retry pass after a provider error on one non-representative head does not re-run the check again on another head already re-run on an earlier pass', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			deps.listEpisodeAffectedHeads.mockResolvedValue([
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
				{ prNumber: '12', headSha: 'h12' },
			]);
			// #11's operator credential is rejected on every pass; #12 is re-run.
			rerunFailedChecks.mockImplementation(async (_p: ProjectConfig, sha: string) =>
				sha === 'h11'
					? { status: 'provider-error', message: '401' }
					: { status: 'requested', checks: ['Verify'] },
			);
			try {
				await resumeSharedCheckFailures(sameBase(), deps);
				await resumeSharedCheckFailures(sameBase(), deps);
				await resumeSharedCheckFailures(sameBase(), deps);
			} finally {
				rerunFailedChecks.mockImplementation(async () => ({
					status: 'requested',
					checks: ['Verify'],
				}));
			}
			const forHead = (sha: string) =>
				rerunFailedChecks.mock.calls.filter(([, headSha]) => headSha === sha).length;
			expect(forHead('h12')).toBe(1);
			expect(forHead('h11')).toBe(3);
			expect(deps.releaseReviewDispatch).toHaveBeenCalledTimes(1);
			expect(deps.releaseReviewDispatch).toHaveBeenCalledWith(expect.stringContaining('h12'));
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
		});

		it('a head re-run on an earlier pass counts as settled, so the episode resolves rerun-passed once the erroring head succeeds', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			deps.listEpisodeAffectedHeads.mockResolvedValue([
				{ prNumber: '10', headSha: 'h10' },
				{ prNumber: '11', headSha: 'h11' },
				{ prNumber: '12', headSha: 'h12' },
			]);
			rerunFailedChecks.mockImplementationOnce(async () => ({
				status: 'provider-error',
				message: '502',
			}));
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.resolveEpisode).not.toHaveBeenCalled();

			await resumeSharedCheckFailures(sameBase(), deps);
			const forHead = (sha: string) =>
				rerunFailedChecks.mock.calls.filter(([, headSha]) => headSha === sha).length;
			expect(forHead('h11')).toBe(2);
			expect(forHead('h12')).toBe(1);
			expect(resumeMerge).toHaveBeenCalledTimes(2);
			expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '10' }));
			expect(deps.recordEpisodeRerunResult).toHaveBeenCalledWith('episode-1', 1, 'passed');
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('treats a provider that throws re-running a non-representative head as unsettled', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			rerunFailedChecks.mockRejectedValueOnce(new Error('boom'));
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
		});

		it.each([
			['nothing-to-rerun', async () => ({ status: 'nothing-to-rerun' }) as const],
			['unsupported', async () => ({ status: 'unsupported', message: 'no API' }) as const],
		])("falls back to merge automation's resume for a non-representative head when the provider answers %s", async (_name, answer) => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			rerunFailedChecks.mockImplementationOnce(answer);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.releaseReviewDispatch).not.toHaveBeenCalled();
			// Not requested: the head's claim is handed back.
			expect(deps.releaseEpisodeRerunPassedHead).toHaveBeenCalledWith('episode-1', {
				prNumber: '11',
				headSha: 'h11',
			});
			expect(resumeMerge).toHaveBeenCalledTimes(2);
			expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '11' }));
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it("falls back to merge automation's resume when there is no operator to re-run a non-representative head as", async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			deps.runAsPullRequestOperator.mockRejectedValueOnce(
				new PullRequestOperatorUnavailableError('no worker'),
			);
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(resumeMerge).toHaveBeenCalledWith(expect.objectContaining({ prNumber: '11' }));
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('counts the check passing as passed even when another check fails', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			getAggregateCheckStatus.mockResolvedValueOnce({
				totalCount: 2,
				checkRuns: [
					{ name: 'Verify', status: 'completed', conclusion: 'success' },
					{ name: 'lint', status: 'completed', conclusion: 'failure' },
				],
			});
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('keeps the episode standing, with the verdict awaited, when a head cannot be settled', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			resumeMerge.mockResolvedValueOnce('failed');
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.recordEpisodeRerunResult).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).not.toHaveBeenCalled();

			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'rerun-passed');
		});

		it('records a red re-run failed and keeps the episode standing', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			getAggregateCheckStatus.mockResolvedValueOnce(red());
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.recordEpisodeRerunResult).toHaveBeenCalledWith('episode-1', 1, 'failed');
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
			expect(resumeMerge).not.toHaveBeenCalled();
		});

		it('waits while the re-run is still running', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			getAggregateCheckStatus.mockResolvedValueOnce({
				totalCount: 1,
				checkRuns: [{ name: 'Verify', status: 'in_progress', conclusion: null }],
			});
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.recordEpisodeRerunResult).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
		});

		it('leaves the verdict for the next pass when the read fails', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([awaiting()]);
			getAggregateCheckStatus.mockRejectedValueOnce(new Error('502'));
			await resumeSharedCheckFailures(sameBase(), deps);
			expect(deps.recordEpisodeRerunResult).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).not.toHaveBeenCalled();
		});

		it('re-runs nothing once the base moved on — base-advanced owns the episode', async () => {
			deps.listStandingEpisodesForRepository.mockResolvedValue([due()]);
			await resumeSharedCheckFailures(input(), deps);
			expect(rerunFailedChecks).not.toHaveBeenCalled();
			expect(deps.resolveEpisode).toHaveBeenCalledWith('episode-1', 'base-advanced');
		});
	});
});

describe('nextSpacedRerunDue', () => {
	const openedAt = new Date('2026-11-15T00:00:00.000Z');

	it('schedules the re-runs 1 h, 3 h and 6 h after the episode opened, then none', () => {
		expect(SPACED_RERUN_OFFSETS_MS).toEqual([HOUR, 3 * HOUR, 6 * HOUR]);
		expect(MAX_SPACED_RERUNS).toBe(3);
		expect(nextSpacedRerunDue({ openedAt, rerunCount: 0 })).toEqual(
			new Date(openedAt.getTime() + HOUR),
		);
		expect(nextSpacedRerunDue({ openedAt, rerunCount: 1 })).toEqual(
			new Date(openedAt.getTime() + 3 * HOUR),
		);
		expect(nextSpacedRerunDue({ openedAt, rerunCount: 2 })).toEqual(
			new Date(openedAt.getTime() + 6 * HOUR),
		);
		expect(nextSpacedRerunDue({ openedAt, rerunCount: 3 })).toBeNull();
	});
});

describe('spacedRerunStep', () => {
	const openedAt = new Date('2026-11-15T00:00:00.000Z');
	const at = (ms: number) => new Date(openedAt.getTime() + ms);
	const idle = { openedAt, lastRerunAt: null, rerunHeadSha: null, lastRerunResult: null };

	it.each([
		[0, HOUR - 1, 'none'],
		[0, HOUR, 'request'],
		[1, 3 * HOUR - 1, 'none'],
		[1, 3 * HOUR, 'request'],
		[2, 6 * HOUR, 'request'],
		[3, 23 * HOUR, 'none'],
	] as const)('with %i spent at +%i ms answers %s', (rerunCount, offset, expected) => {
		const settled =
			rerunCount === 0
				? idle
				: { ...idle, lastRerunAt: openedAt, rerunHeadSha: 'h', lastRerunResult: 'failed' as const };
		expect(spacedRerunStep({ ...settled, rerunCount }, at(offset))).toBe(expected);
	});

	it('settles inside RERUN_SETTLE_MS of the request, then evaluates — and requests nothing meanwhile', () => {
		const pending = {
			openedAt,
			rerunCount: 1,
			lastRerunAt: at(HOUR),
			rerunHeadSha: 'h',
			lastRerunResult: null,
		};
		expect(spacedRerunStep(pending, at(HOUR + 60_000))).toBe('settling');
		expect(spacedRerunStep(pending, at(HOUR + 2 * 60_000))).toBe('evaluate');
		// Still awaiting its verdict when the next falls due: that one waits.
		expect(spacedRerunStep(pending, at(3 * HOUR))).toBe('evaluate');
	});
});
