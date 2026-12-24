/**
 * The bound on a shared check failure's base-branch repair (issue #1490, shared
 * failure repair 3/6). Issue #1489 files one repair card for an episode whose CI
 * diagnoses blame the base branch (`./shared-check-failure.ts`,
 * `startSharedCheckRepair`), and nothing followed it up: a repair whose
 * Implementation failed, whose pull request was closed or handed to the operator,
 * or which merged without clearing the check left the episode standing silently
 * until it expired.
 *
 * Each base-branch-health pass (`./base-branch-health.ts`) now hands its base head
 * to {@link followUpSharedCheckRepairs}, which reads the repository's standing
 * episodes with an active repair (one database read, and no provider read when
 * there are none) and judges each one's attempt ({@link classifyRepairState}):
 *
 * - **in progress** — Implementation has not settled, or its pull request is open
 *   and still SWARM's: nothing.
 * - **merged** — the pull request merged: the first pass to see it records when
 *   (`repair_merged_at`; the provider reports no merge instant). The base-advanced
 *   resume (`resumeSharedCheckFailures`) normally resolves the episode next.
 * - **failed** — Implementation settled terminally `failed` (and no dispatch is
 *   retrying it), the pull request was closed unmerged, SWARM handed it to the
 *   operator (the review cap, the Respond-to-CI fix cap, or an approved head whose
 *   checks stayed red), or the episode still stands
 *   {@link SHARED_CHECK_REPAIR_MERGE_GRACE_MS} after the merge was first seen.
 *
 * A failed attempt is retried with a new card while fewer than
 * `MAX_SHARED_CHECK_REPAIR_ATTEMPTS` cards were filed: the successor is claimed
 * once (`claimNextEpisodeRepairAttempt`, keyed on the failed task and the attempt
 * count), and its brief names every previous attempt and how it ended. Once
 * attempts run out, the winner of the once-only claim
 * (`claimEpisodeRepairExhaustedReport`) writes one structured error log and one
 * durable `failed` Respond-to-CI run with the `shared-check-repair-exhausted`
 * diagnosis, naming the check, the cause and each attempt with its card, pull
 * request and outcome. The episode itself keeps standing: its pull requests stay
 * stopped until the base advances or it expires.
 *
 * Never throws: every episode is followed up in its own try/catch, and a failure
 * after a claim is logged and not retried (the claim is spent), on
 * `startSharedCheckRepair`'s posture.
 */

import type { ProjectConfig } from '../config/schema.js';
import { getActiveDispatchByRunId } from '../db/repositories/dispatchesRepository.js';
import {
	getReviewVerdictByHead,
	isCapReachingRequestChanges,
} from '../db/repositories/reviewVerdictsRepository.js';
import {
	createFailedRun,
	findCiDiagnosisForHead,
	findOperatorHandoffKindForPullRequest,
	findStoredPullRequestUrl,
	getLatestRunForTask,
} from '../db/repositories/runsRepository.js';
import {
	claimEpisodeRepairExhaustedReport,
	claimNextEpisodeRepairAttempt,
	listEpisodeAffectedHeads,
	listStandingRepairEpisodes,
	markEpisodeRepairMerged,
	recordEpisodeRepair,
	type SharedCheckRepairAttempt,
	type SharedCheckRepairFailure,
	type StandingRepairEpisode,
} from '../db/repositories/sharedCheckFailuresRepository.js';
import { requireProjectPMProvider } from '../integrations/pm/registry.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import type { SCMProvider } from '../scm/types.js';
import { operatorHandoffDiagnosis } from '../worker/failure-diagnosis.js';
import {
	type AffectedHead,
	composeRepairBrief,
	describeRepairAttempt,
	enqueueRepairImplementation,
	fileSharedCheckRepairCard,
	MAX_SHARED_CHECK_REPAIR_ATTEMPTS,
	readSharedDiagnoses,
	SHARED_CHECK_EPISODE_MAX_AGE_MS,
	SHARED_CHECK_WINDOW_MS,
	type SharedCheckFailureDeps,
} from './shared-check-failure.js';

/**
 * How long an episode may still stand after its repair's pull request was first
 * seen merged before the repair counts as failed. Two hours covers the merge's
 * base push reaching the next base-branch-health pass, the base's own CI and the
 * affected pull requests' resumed checks, with room to spare inside the episode's
 * 24 h life.
 */
export const SHARED_CHECK_REPAIR_MERGE_GRACE_MS = 2 * 60 * 60 * 1000;

/** How SWARM handed a repair's open pull request to the operator, when it did. */
export type RepairHandoff = Extract<
	SharedCheckRepairFailure,
	'review-cap' | 'ci-fix-cap' | 'approved-head-handed-off'
>;

/** What {@link classifyRepairState} judges an attempt by. */
export interface RepairStateInput {
	/** The repair task's latest Implementation run, when it has one. */
	implementation?: {
		status: string;
		/** Whether a dispatch is still due to run it (a manual retry, say). */
		dispatchActive: boolean;
	};
	/** The pull request the attempt delivered, when it delivered one. */
	pullRequest?: { state: 'open' | 'closed'; merged: boolean };
	/** How SWARM handed the open pull request to the operator, or `null`. */
	handoff: RepairHandoff | null;
	/** When the sweep first saw the pull request merged; `null` until then. */
	mergedAt: Date | null;
	now: Date;
}

export type RepairState =
	| { state: 'in-progress' }
	| { state: 'merged' }
	| { state: 'failed'; reason: SharedCheckRepairFailure };

/**
 * Judge one repair attempt, pure. A delivered pull request decides it: merged is
 * `merged` until {@link SHARED_CHECK_REPAIR_MERGE_GRACE_MS} after the merge was
 * first seen and `failed` (`still-failing-after-merge`) after; closed unmerged
 * fails; open fails only once SWARM handed it to the operator. With no pull
 * request, only an Implementation run settled `failed` with no dispatch retrying
 * it fails; anything else — no run yet, running, retry-pending, a retry queued —
 * is in progress.
 */
export function classifyRepairState(input: RepairStateInput): RepairState {
	const { pullRequest } = input;
	if (pullRequest) {
		if (pullRequest.merged) {
			const outlived =
				input.mergedAt !== null &&
				input.now.getTime() - input.mergedAt.getTime() >= SHARED_CHECK_REPAIR_MERGE_GRACE_MS;
			return outlived
				? { state: 'failed', reason: 'still-failing-after-merge' }
				: { state: 'merged' };
		}
		if (pullRequest.state === 'closed') return { state: 'failed', reason: 'pull-request-closed' };
		return input.handoff ? { state: 'failed', reason: input.handoff } : { state: 'in-progress' };
	}
	if (input.implementation?.status === 'failed' && !input.implementation.dispatchActive) {
		return { state: 'failed', reason: 'implementation-failed' };
	}
	return { state: 'in-progress' };
}

/**
 * The pull-request number at the end of a provider's pull-request URL — every
 * provider's ends in `/<number>`, as `findPullRequestProducerWorkerId` relies on.
 * `null` for a URL that does not.
 */
export function pullRequestNumberFromUrl(url: string): string | null {
	return /\/(\d+)\/?$/.exec(url)?.[1] ?? null;
}

export interface RepairsExhaustedReportInput {
	repository: string;
	check: string;
	affected: readonly AffectedHead[];
	/** Every failed attempt, oldest first. */
	history: readonly SharedCheckRepairAttempt[];
}

/**
 * The once-only report that an episode's repairs ran out, pure: the check, the
 * affected pull requests, the cause SWARM's CI agent named (a repair is only
 * filed when it blamed the base branch) and each attempt with its card, pull
 * request and how it ended.
 */
export function composeRepairsExhaustedReport(input: RepairsExhaustedReportInput): string {
	const { repository, check, affected, history } = input;
	const prs =
		affected.length > 0 ? ` (${affected.map((head) => `#${head.prNumber}`).join(', ')})` : '';
	const attempts = history.map(describeRepairAttempt).join('; ');
	return (
		`Shared check failure repair exhausted: check ${check} fails on approved pull requests in ` +
		`${repository}${prs}, and SWARM's CI agent attributed it to the base branch. SWARM tried ` +
		`${history.length} repair${history.length === 1 ? '' : 's'} and none cleared it: ${attempts}. ` +
		'SWARM will not file another repair for this failure. Fix the check on the base branch by ' +
		'hand — SWARM resumes the affected pull requests once the base branch advances and is not red.'
	);
}

/** The reads and writes {@link followUpSharedCheckRepairs} makes, injectable for tests. */
export interface RepairFollowUpDeps
	extends Pick<
		SharedCheckFailureDeps,
		'repairBoard' | 'recordEpisodeRepair' | 'enqueueRepairImplementation' | 'findCiDiagnosisForHead'
	> {
	listStandingRepairEpisodes: typeof listStandingRepairEpisodes;
	markEpisodeRepairMerged: typeof markEpisodeRepairMerged;
	claimNextEpisodeRepairAttempt: typeof claimNextEpisodeRepairAttempt;
	claimEpisodeRepairExhaustedReport: typeof claimEpisodeRepairExhaustedReport;
	listEpisodeAffectedHeads: typeof listEpisodeAffectedHeads;
	getLatestRunForTask: typeof getLatestRunForTask;
	findStoredPullRequestUrl: typeof findStoredPullRequestUrl;
	getActiveDispatchByRunId: (runId: string) => Promise<unknown>;
	findOperatorHandoffKindForPullRequest: typeof findOperatorHandoffKindForPullRequest;
	getReviewVerdictByHead: typeof getReviewVerdictByHead;
	createFailedRun: typeof createFailedRun;
}

// Wrapped rather than referenced, so a suite that mocks a repository module
// without these functions can still import this one.
const defaultDeps: RepairFollowUpDeps = {
	listStandingRepairEpisodes: (projectId, repository, openedAfter) =>
		listStandingRepairEpisodes(projectId, repository, openedAfter),
	markEpisodeRepairMerged: (episodeId, taskId) => markEpisodeRepairMerged(episodeId, taskId),
	claimNextEpisodeRepairAttempt: (episodeId, failed) =>
		claimNextEpisodeRepairAttempt(episodeId, failed),
	claimEpisodeRepairExhaustedReport: (episodeId, failed) =>
		claimEpisodeRepairExhaustedReport(episodeId, failed),
	listEpisodeAffectedHeads: (projectId, repository, checkName, since) =>
		listEpisodeAffectedHeads(projectId, repository, checkName, since),
	getLatestRunForTask: (projectId, repository, taskId, phase) =>
		getLatestRunForTask(projectId, repository, taskId, phase),
	findStoredPullRequestUrl: (projectId, repository, taskId) =>
		findStoredPullRequestUrl(projectId, repository, taskId),
	getActiveDispatchByRunId: (runId) => getActiveDispatchByRunId(runId),
	findOperatorHandoffKindForPullRequest: (projectId, repository, prNumber, kinds) =>
		findOperatorHandoffKindForPullRequest(projectId, repository, prNumber, kinds),
	getReviewVerdictByHead: (projectId, repository, prNumber, headSha) =>
		getReviewVerdictByHead(projectId, repository, prNumber, headSha),
	createFailedRun: (input) => createFailedRun(input),
	findCiDiagnosisForHead: (projectId, repository, prNumber, headSha) =>
		findCiDiagnosisForHead(projectId, repository, prNumber, headSha),
	repairBoard: (project) => requireProjectPMProvider(project),
	recordEpisodeRepair: (episodeId, repair) => recordEpisodeRepair(episodeId, repair),
	enqueueRepairImplementation: (project, workItemId, episodeId, attempt) =>
		enqueueRepairImplementation(project, workItemId, episodeId, attempt),
};

export interface FollowUpSharedCheckRepairsInput {
	/** Scoped to the repository whose base branch was just read. */
	project: ProjectConfig;
	scm: Pick<SCMProvider, 'getPullRequest'>;
	/** The base branch's head this pass read — named in a retry's brief. */
	baseHeadSha: string;
}

/**
 * The base-branch-health sweep's follow-up of every active repair in this
 * repository (issue #1490): judge each attempt, record a merge the first time it
 * is seen, retry a failed one while attempts remain, and report once when they
 * run out. Never throws.
 */
export async function followUpSharedCheckRepairs(
	input: FollowUpSharedCheckRepairsInput,
	deps: RepairFollowUpDeps = defaultDeps,
): Promise<void> {
	const { project } = input;
	let episodes: StandingRepairEpisode[];
	try {
		episodes = await deps.listStandingRepairEpisodes(
			project.id,
			project.repo,
			new Date(Date.now() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
		);
	} catch (err) {
		logger.warn('shared check repair: could not read the active repairs', {
			projectId: project.id,
			repository: project.repo,
			error: describeError(err),
		});
		return;
	}
	for (const episode of episodes) {
		const context = {
			projectId: project.id,
			repository: project.repo,
			episodeId: episode.id,
			check: episode.checkName,
			taskId: episode.repairTaskId,
			attempt: episode.repairAttempts,
		};
		try {
			const { state, prNumber } = await observeRepair(input, episode, deps);
			if (state.state === 'in-progress') continue;
			if (state.state === 'merged') {
				if (episode.repairMergedAt === null) {
					await deps.markEpisodeRepairMerged(episode.id, episode.repairTaskId);
					logger.info('shared check repair: the repair merged — waiting for the base', {
						...context,
						prNumber,
					});
				}
				continue;
			}
			const failed: SharedCheckRepairAttempt = {
				attempt: episode.repairAttempts,
				workItemId: episode.repairWorkItemId,
				taskId: episode.repairTaskId,
				prNumber,
				outcome: state.reason,
				endedAt: new Date().toISOString(),
			};
			logger.warn('shared check repair: the repair attempt failed', {
				...context,
				prNumber,
				outcome: state.reason,
			});
			if (episode.repairAttempts < MAX_SHARED_CHECK_REPAIR_ATTEMPTS) {
				await retryRepair(input, episode, failed, deps);
			} else {
				await reportRepairsExhausted(input, episode, failed, deps);
			}
		} catch (err) {
			logger.warn('shared check repair: could not follow up the repair', {
				...context,
				error: describeError(err),
			});
		}
	}
}

/**
 * Read what one attempt's state is judged by: the pull request its task delivered
 * (one provider read) and, while it is open, whether SWARM handed it to the
 * operator; with none, the task's latest Implementation run and whether a
 * dispatch is still due to run it. Throws what the reads throw.
 */
async function observeRepair(
	input: FollowUpSharedCheckRepairsInput,
	episode: StandingRepairEpisode,
	deps: RepairFollowUpDeps,
): Promise<{ state: RepairState; prNumber: string | null }> {
	const { project } = input;
	const taskId = episode.repairTaskId;
	const url = await deps.findStoredPullRequestUrl(project.id, project.repo, taskId);
	const prNumber = url ? pullRequestNumberFromUrl(url) : null;
	const observed: RepairStateInput = {
		handoff: null,
		mergedAt: episode.repairMergedAt,
		now: new Date(),
	};
	if (prNumber) {
		const pr = await input.scm.getPullRequest(project, Number(prNumber), 'reviewer');
		observed.pullRequest = { state: pr.state, merged: pr.merged };
		if (pr.state === 'open')
			observed.handoff = await readHandoff(project, prNumber, pr.headSha, deps);
	} else {
		const run = await deps.getLatestRunForTask(project.id, project.repo, taskId, 'implementation');
		if (run) {
			const dispatchActive =
				run.status === 'failed' && (await deps.getActiveDispatchByRunId(run.id)) !== undefined;
			observed.implementation = { status: run.status, dispatchActive };
		}
	}
	return { state: classifyRepairState(observed), prNumber };
}

/**
 * How SWARM handed a repair's open pull request to the operator, or `null`: a
 * deliberate hand-off run on it (the Respond-to-CI fix cap, or an approved head
 * whose checks stayed red), else a cap-reaching `request-changes` verdict on its
 * current head — the review cap, which stops the automatic cycle without writing
 * a run.
 */
async function readHandoff(
	project: ProjectConfig,
	prNumber: string,
	headSha: string,
	deps: RepairFollowUpDeps,
): Promise<RepairHandoff | null> {
	const kind = await deps.findOperatorHandoffKindForPullRequest(
		project.id,
		project.repo,
		prNumber,
		['ci-fix-attempts-exhausted', 'approved-head-needs-operator'],
	);
	if (kind === 'ci-fix-attempts-exhausted') return 'ci-fix-cap';
	if (kind === 'approved-head-needs-operator') return 'approved-head-handed-off';
	const verdict = await deps.getReviewVerdictByHead(project.id, project.repo, prNumber, headSha);
	return verdict && isCapReachingRequestChanges(verdict.ordinal, verdict.verdict)
		? 'review-cap'
		: null;
}

/** The heads an episode covered — the sightings that opened it predate it. */
function affectedHeadsOf(
	input: FollowUpSharedCheckRepairsInput,
	episode: StandingRepairEpisode,
	deps: RepairFollowUpDeps,
): Promise<AffectedHead[]> {
	const { project } = input;
	return deps.listEpisodeAffectedHeads(
		project.id,
		project.repo,
		episode.checkName,
		new Date(episode.openedAt.getTime() - SHARED_CHECK_WINDOW_MS),
	);
}

/**
 * Claim the attempt after `failed` and file its card, whose brief names every
 * previous attempt. The loser of the claim does nothing; a failure after winning
 * it reaches the caller, which logs it — the claim is spent.
 */
async function retryRepair(
	input: FollowUpSharedCheckRepairsInput,
	episode: StandingRepairEpisode,
	failed: SharedCheckRepairAttempt,
	deps: RepairFollowUpDeps,
): Promise<void> {
	const { project } = input;
	if (!(await deps.claimNextEpisodeRepairAttempt(episode.id, failed))) {
		logger.info('shared check repair: the next attempt was already claimed by another caller', {
			episodeId: episode.id,
			taskId: failed.taskId,
		});
		return;
	}
	const attempt = failed.attempt + 1;
	const affected = await affectedHeadsOf(input, episode, deps);
	const diagnosed = await readSharedDiagnoses(input, affected, deps);
	const brief = composeRepairBrief({
		repository: project.repo,
		baseBranch: project.baseBranch,
		baseHeadSha: input.baseHeadSha,
		check: episode.checkName,
		affected,
		diagnosed,
		episodeId: episode.id,
		attempt,
		previousAttempts: [...episode.repairHistory, failed],
	});
	await fileSharedCheckRepairCard(
		project,
		{ episodeId: episode.id, check: episode.checkName, attempt, ...brief },
		deps,
	);
}

/**
 * Claim the once-only exhaustion report and write it: one structured error log
 * and one durable `failed` run with the `shared-check-repair-exhausted` diagnosis
 * — so Resolve problem never attempts it — anchored, like the episode's own
 * report, on an affected pull request's Respond-to-CI task, or on the last
 * repair task when no affected head can be read. Each write is best-effort.
 */
async function reportRepairsExhausted(
	input: FollowUpSharedCheckRepairsInput,
	episode: StandingRepairEpisode,
	failed: SharedCheckRepairAttempt,
	deps: RepairFollowUpDeps,
): Promise<void> {
	const { project } = input;
	const history = await deps.claimEpisodeRepairExhaustedReport(episode.id, failed);
	if (!history) {
		logger.info('shared check repair: exhaustion already reported by another caller', {
			episodeId: episode.id,
		});
		return;
	}
	let affected: AffectedHead[] = [];
	try {
		affected = await affectedHeadsOf(input, episode, deps);
	} catch (err) {
		logger.warn('shared check repair: could not read the affected heads for the report', {
			episodeId: episode.id,
			error: describeError(err),
		});
	}
	const error = composeRepairsExhaustedReport({
		repository: project.repo,
		check: episode.checkName,
		affected,
		history,
	});
	logger.error('shared check repair: every permitted repair attempt failed', {
		projectId: project.id,
		repository: project.repo,
		episodeId: episode.id,
		check: episode.checkName,
		attempts: history,
	});
	const [anchor] = affected;
	try {
		await deps.createFailedRun({
			projectId: project.id,
			repository: project.repo,
			...(anchor
				? { taskId: `${anchor.prNumber}-ci`, phase: 'respond-to-ci', prNumber: anchor.prNumber }
				: { taskId: failed.taskId, phase: 'implementation' }),
			failureDiagnosis: operatorHandoffDiagnosis({
				kind: 'shared-check-repair-exhausted',
				check: episode.checkName,
				attempts: history.length,
			}),
			error,
		});
	} catch (err) {
		logger.error('shared check repair: failed to record the exhaustion report run', {
			episodeId: episode.id,
			error: describeError(err),
		});
	}
}
