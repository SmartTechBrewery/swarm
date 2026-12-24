/**
 * The shared check failure (issue #1464, phase 1 of 2) — the same check, which
 * SWARM's own CI agent adjudicated `no-fix`, failing on **two or more** open
 * approved pull-request heads of one repository at once.
 *
 * The approved-head re-run policy (`./approved-head-checks-rerun.ts`, issues
 * #1128/#1463) is per head: it re-runs each head's failed checks up to three
 * times, then writes a per-head operator notice, and Resolve problem's red-head
 * leg (`./resolve-problem-red-head.ts`) attempts each red head it finds quiet. One
 * flaky check on the base branch therefore produced N rounds of re-runs, N notices
 * and N Resolve problem candidates for one problem. This module recognises that
 * shape, records it as one `(project, repository, check)` **episode** and reports
 * it once; while the episode stands, the policy answers `shared-failure` for the
 * heads it covers and does nothing else.
 *
 * - **Observation.** Every time the policy is applied to an adjudicated red
 *   approved head, each failing check is recorded against that head
 *   (`shared_check_failure_observations`).
 * - **Detection.** A check is shared once it has sightings on at least
 *   {@link MIN_SHARED_CHECK_PULL_REQUESTS} distinct pull requests inside
 *   {@link SHARED_CHECK_WINDOW_MS}, each still open on the head it was sighted on
 *   — confirmed with one `getPullRequest` read per *other* pull request, at most
 *   {@link MAX_SHARED_CHECK_PROBES}. A provider error fails closed: that pull
 *   request does not count. Openness is never assumed.
 * - **Episode.** One standing row per `(project, repository, check)`; it stands
 *   while unresolved and younger than {@link SHARED_CHECK_EPISODE_MAX_AGE_MS}.
 *   It records the base branch's head it opened against, best-effort.
 * - **Once-only report.** Whoever wins the episode's `reported_at` claim writes
 *   one structured error log and one durable `failed` Respond-to-CI run with the
 *   `shared-check-failure` diagnosis, which Resolve problem never attempts. No
 *   pull-request comment: per-PR notices are what this removes. A pull request
 *   joining a standing episode later gets an `info` log only.
 * - **Runners.** The report names where each failed attempt ran, where the
 *   provider reports it (`describeFailedCheckAttempts`, issue #1468). Episodes are
 *   not split by runner: the contract offers no stable runner identity to key on.
 * - **Diagnosis.** The report also states what SWARM's CI agent recorded on each
 *   affected head when it settled `no-fix` (`runs.ci_diagnosis`, issue #1488): the
 *   cause it attributed the failure to, the failing tests it named and an excerpt
 *   of its explanation.
 * - **Base-branch repair (issue #1489).** When those diagnoses blame the base
 *   branch ({@link repairWarranted}), the report is followed by one SWARM repair
 *   card for the episode ({@link startSharedCheckRepair}): filed in the episode's
 *   repository with the automation label, carrying the check, the failing tests,
 *   the affected pull requests and a hard rule against weakening tests, and started
 *   straight into Implementation from the current base branch — exempt from the WIP
 *   limit (`./wip-limit.ts`). Its pull request merges through normal Review and
 *   required checks; the base-advanced resume below then frees the others. The
 *   repair's own pull request is never absorbed into the episode it repairs: its
 *   failing checks are not recorded against the episode, and the policy stays per
 *   head for it.
 * - **No repair (issue #1490).** When the diagnoses do not blame the base branch —
 *   or blame the CI environment — the report says so plainly
 *   ({@link summarizeNoRepairCause}): the cause is outside the code, or not the
 *   base branch, and what SWARM tried (its re-runs and its CI agent's diagnoses).
 *   Following up a repair that was started — retrying it at most
 *   `MAX_SHARED_CHECK_REPAIR_ATTEMPTS` times and reporting once when they run out —
 *   is `./shared-check-repair-attempts.ts`.
 *
 * - **A different failure (issue #1492).** An episode records the #1474 failure
 *   signature it opened on (the check's latest attempt and first failed step, on
 *   the head whose sighting opened it). A head whose own signature for that check
 *   names a different concrete failed step ({@link headFailsDifferently}) is not
 *   absorbed: its check is neither recorded nor answered shared, so the policy
 *   judges it per head — re-runs, #1474's failure-change re-route to Respond-to-CI
 *   — the repair's own head included. No signature on either side, or no failed
 *   step on either side (a lost runner), keeps the absorption unconditional.
 *
 * - **Base advanced (issue #1471, phase 2).** The base-branch-health sweep
 *   (`./base-branch-health.ts`) hands every pass's base head to
 *   {@link resumeSharedCheckFailures}. Once the base has moved past the head an
 *   episode opened against and is not red, the episode is resolved
 *   `base-advanced` — once every affected head has been settled, so new reds on
 *   that check are judged per head again. Each affected approved pull request
 *   still open on the head it was sighted on, and not already handed to the
 *   operator, is tried once more first: its merge is resumed with a flag that
 *   brings a stale red head up to date instead of refusing it, and the updated
 *   head's own CI decides. A head that could not be settled this pass (a failed
 *   read or dispatch) keeps the episode standing, so the next pass retries it.
 *
 * - **Spaced re-runs (issue #1491).** While the base has *not* moved, the same
 *   sweep re-runs the episode's check on one representative affected head — the
 *   newest still open on the head it was sighted on and not handed to the operator
 *   — about {@link SPACED_RERUN_OFFSETS_MS} (1 h, 3 h, 6 h) after the episode
 *   opened, at most {@link MAX_SPACED_RERUNS} times ({@link advanceSpacedRerun}).
 *   Each attempt is claimed by a compare-and-swap on the episode's `rerun_count`
 *   and its verdict read on a later pass, at least `RERUN_SETTLE_MS` after the
 *   request, off the head's own checks. A pass resumes every affected head exactly
 *   as `base-advanced` does and resolves the episode `rerun-passed`, so a
 *   time-dependent or environmental failure does not stay blocked for up to 24 h; a
 *   red one keeps the episode standing. A provider error hands the claim back for
 *   the next pass.
 *
 * Lives under `src/dispatch/` beside the policy it serves.
 */

import type { ProjectConfig } from '../config/schema.js';
import { getApprovedHeadSlot } from '../db/repositories/reviewVerdictsRepository.js';
import { createFailedRun, findCiDiagnosisForHead } from '../db/repositories/runsRepository.js';
import {
	type CheckFailureHeadKey,
	type CheckFailureObservation,
	claimEpisodeRepair,
	claimEpisodeReport,
	claimEpisodeRerun,
	claimEpisodeRerunPassedHead,
	findRerunPassedResolutions,
	findStandingEpisodeRepairTasks,
	findStandingEpisodes,
	listEpisodeAffectedHeads,
	listRecentCheckFailureObservations,
	listStandingEpisodesForRepository,
	openEpisode,
	recordCheckFailureObservations,
	recordEpisodeRepair,
	recordEpisodeRerunResult,
	releaseEpisodeRerun,
	releaseEpisodeRerunPassedHead,
	resolveEpisode,
	type SharedCheckFailureEpisode,
	type SharedCheckRepairAttempt,
	type SharedCheckRepairFailure,
	type StandingSharedCheckFailureEpisode,
	stampEpisodeBaseHead,
} from '../db/repositories/sharedCheckFailuresRepository.js';
import type { AdjudicatedFailureSignature } from '../db/schema/reviewVerdicts.js';
import {
	attributedToOperator,
	PullRequestOperatorUnavailableError,
	runAsPullRequestOperator,
} from '../identity/pull-request-operator.js';
import { requireProjectPMAdapter, requireProjectPMProvider } from '../integrations/pm/registry.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { taskIdForRepository } from '../pipeline/task-identity.js';
import { resolveAutomationLabel } from '../pm/automation-label.js';
import type { PMProvider } from '../pm/types.js';
import type { SwarmJob } from '../queue/jobs.js';
import { priorityFor } from '../queue/producer.js';
import { type CiDiagnosis, type CiFailureCause, truncateText } from '../scm/ci-diagnosis.js';
import { SWARM_GENERATED_FOOTER, swarmMarker } from '../scm/swarm-origin.js';
import type { CheckAttemptRunner, RerunFailedChecksOutcome, SCMProvider } from '../scm/types.js';
import { decideAggregateCheckOutcome } from '../triggers/handlers/aggregate-check-decision.js';
import {
	buildReviewDispatchKey,
	releaseReviewDispatch,
} from '../triggers/review-dispatch-dedup.js';
import { operatorHandoffDiagnosis } from '../worker/failure-diagnosis.js';
import type { MergeResumeResult } from '../worker/merge-automation.js';
import { RERUN_SETTLE_MS } from './approved-head-checks-rerun.js';
import { createAndPublishDispatch } from './dispatcher.js';
import { failureMateriallyChanged, failureSignatureOf } from './failure-signature.js';
import { findTaskIdForPrBranch } from './pr-branch-task.js';

/** How recent a sighting must be to count toward a shared failure — the red-head leg's lookback. */
export const SHARED_CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long an episode stands once opened. Nothing resolves one in phase 1, so this
 * is what keeps a check that flaked once from being suppressed in its repository
 * for good.
 */
export const SHARED_CHECK_EPISODE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The most other pull requests one detection reads from the provider, per check. */
export const MAX_SHARED_CHECK_PROBES = 10;

/** How many distinct pull requests make a failure shared. */
export const MIN_SHARED_CHECK_PULL_REQUESTS = 2;

/** One affected approved head. */
export interface AffectedHead {
	prNumber: string;
	headSha: string;
}

/**
 * Per check, the *other* pull requests to confirm before the failure counts as
 * shared: their latest sighted head each, newest first, never the current pull
 * request (another head of the same pull request is not a second pull request).
 * Pure.
 */
export function sharedCheckCandidates(
	observations: readonly CheckFailureObservation[],
	current: AffectedHead,
	checks: readonly string[],
): Map<string, AffectedHead[]> {
	const candidates = new Map<string, AffectedHead[]>();
	for (const check of checks) {
		const latest = new Map<string, CheckFailureObservation>();
		for (const observation of observations) {
			if (observation.checkName !== check || observation.prNumber === current.prNumber) continue;
			const seen = latest.get(observation.prNumber);
			if (!seen || observation.observedAt > seen.observedAt) {
				latest.set(observation.prNumber, observation);
			}
		}
		if (latest.size + 1 < MIN_SHARED_CHECK_PULL_REQUESTS) continue;
		candidates.set(
			check,
			[...latest.values()]
				.sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime())
				.map(({ prNumber, headSha }) => ({ prNumber, headSha })),
		);
	}
	return candidates;
}

/** The writes and reads this module makes, injectable for tests. */
export interface SharedCheckFailureDeps {
	recordCheckFailureObservations: typeof recordCheckFailureObservations;
	listRecentCheckFailureObservations: typeof listRecentCheckFailureObservations;
	/** The checks a spaced re-run just proved transient (issue #1491). */
	findRerunPassedResolutions: typeof findRerunPassedResolutions;
	findStandingEpisodes: typeof findStandingEpisodes;
	openEpisode: typeof openEpisode;
	claimEpisodeReport: typeof claimEpisodeReport;
	stampEpisodeBaseHead: typeof stampEpisodeBaseHead;
	createFailedRun: typeof createFailedRun;
	findCiDiagnosisForHead: typeof findCiDiagnosisForHead;
	/** The base-branch repair (issue #1489). */
	findStandingEpisodeRepairTasks: typeof findStandingEpisodeRepairTasks;
	findTaskIdForPrBranch: (project: ProjectConfig, prBranch: string) => Promise<string | undefined>;
	claimEpisodeRepair: typeof claimEpisodeRepair;
	recordEpisodeRepair: typeof recordEpisodeRepair;
	/** The project's board, for the repair card's find-or-create. */
	repairBoard: (
		project: ProjectConfig,
	) => Pick<PMProvider, 'findWorkItemByDescriptionMarker' | 'createWorkItem'>;
	/** Start the repair card's Implementation ({@link enqueueRepairImplementation}). */
	enqueueRepairImplementation: (
		project: ProjectConfig,
		workItemId: string,
		episodeId: string,
		attempt: number,
	) => Promise<void>;
	/** The re-runs SWARM requested on an affected head, for the no-repair report (issue #1490). */
	getApprovedHeadSlot: typeof getApprovedHeadSlot;
}

// Wrapped rather than referenced, so a suite that mocks either repository module
// without these functions can still import this one.
const defaultDeps: SharedCheckFailureDeps = {
	recordCheckFailureObservations: (key, checks) => recordCheckFailureObservations(key, checks),
	listRecentCheckFailureObservations: (projectId, repository, checks, since) =>
		listRecentCheckFailureObservations(projectId, repository, checks, since),
	findRerunPassedResolutions: (projectId, repository, checks, resolvedAfter) =>
		findRerunPassedResolutions(projectId, repository, checks, resolvedAfter),
	findStandingEpisodes: (projectId, repository, checks, openedAfter) =>
		findStandingEpisodes(projectId, repository, checks, openedAfter),
	openEpisode: (projectId, repository, check, expiredAtOrBefore, failureSignature) =>
		openEpisode(projectId, repository, check, expiredAtOrBefore, failureSignature),
	claimEpisodeReport: (episodeId) => claimEpisodeReport(episodeId),
	stampEpisodeBaseHead: (episodeId, baseHeadSha) => stampEpisodeBaseHead(episodeId, baseHeadSha),
	createFailedRun: (input) => createFailedRun(input),
	findCiDiagnosisForHead: (projectId, repository, prNumber, headSha) =>
		findCiDiagnosisForHead(projectId, repository, prNumber, headSha),
	findStandingEpisodeRepairTasks: (projectId, repository, checks, openedAfter) =>
		findStandingEpisodeRepairTasks(projectId, repository, checks, openedAfter),
	findTaskIdForPrBranch: (project, prBranch) => findTaskIdForPrBranch(project, prBranch),
	claimEpisodeRepair: (episodeId) => claimEpisodeRepair(episodeId),
	recordEpisodeRepair: (episodeId, repair) => recordEpisodeRepair(episodeId, repair),
	repairBoard: (project) => requireProjectPMProvider(project),
	enqueueRepairImplementation: (project, workItemId, episodeId, attempt) =>
		enqueueRepairImplementation(project, workItemId, episodeId, attempt),
	getApprovedHeadSlot: (key) => getApprovedHeadSlot(key),
};

export interface NoteAdjudicatedCheckFailuresInput {
	/** Scoped to the pull request's repository. */
	project: ProjectConfig;
	scm: Pick<SCMProvider, 'getPullRequest' | 'describeFailedCheckAttempts' | 'getBranchHead'>;
	prNumber: string;
	/** The approved head whose red was adjudicated. */
	headSha: string;
	failedChecks: string[];
	/** The payload a dashboard "Retry now" on the report run rebuilds its dispatch from. */
	jobPayload?: SwarmJob;
}

/**
 * Record this adjudicated red approved head's failing checks, detect any that fail
 * on several pull requests, open and report each such episode once, and answer the
 * checks a standing episode covers. A check the head fails differently from the
 * way its standing episode opened on ({@link headFailsDifferently}, issue #1492)
 * is left out altogether — neither recorded against the episode nor answered as
 * shared — so the policy judges it per head. Throws what the database throws —
 * the policy catches it and falls open to its per-head behaviour.
 */
export async function noteAdjudicatedCheckFailures(
	input: NoteAdjudicatedCheckFailuresInput,
	deps: SharedCheckFailureDeps = defaultDeps,
): Promise<Set<string>> {
	const { project, prNumber, headSha } = input;
	const failing = [...new Set(input.failedChecks)];
	const shared = new Set<string>();
	if (failing.length === 0) return shared;

	const now = Date.now();
	const openedAfter = new Date(now - SHARED_CHECK_EPISODE_MAX_AGE_MS);
	const repairing = await checksThisPullRequestRepairs(input, failing, openedAfter, deps);
	const checks = failing.filter((check) => !repairing.has(check));
	if (checks.length === 0) return shared;

	const signatureOf = headSignatureReader(input);
	const standing = await deps.findStandingEpisodes(project.id, project.repo, checks, openedAfter);
	const diverged = new Set<string>();
	for (const episode of standing) {
		if (await headFailsDifferently(input, episode, signatureOf)) {
			diverged.add(episode.checkName);
			continue;
		}
		shared.add(episode.checkName);
		logger.info('shared check failure: another pull request fails a check already reported', {
			prNumber,
			headSha,
			check: episode.checkName,
			episodeOpenedAt: episode.openedAt.toISOString(),
		});
	}

	const recorded = checks.filter((check) => !diverged.has(check));
	if (recorded.length === 0) return shared;
	const key: CheckFailureHeadKey = {
		projectId: project.id,
		repository: project.repo,
		prNumber,
		headSha,
	};
	await deps.recordCheckFailureObservations(key, recorded);

	const unshared = recorded.filter((check) => !shared.has(check));
	if (unshared.length === 0) return shared;
	const windowStart = new Date(now - SHARED_CHECK_WINDOW_MS);
	const observations = sightingsSinceRerunPassed(
		await deps.listRecentCheckFailureObservations(project.id, project.repo, unshared, windowStart),
		await deps.findRerunPassedResolutions(project.id, project.repo, unshared, windowStart),
	);
	const current: AffectedHead = { prNumber, headSha };
	for (const [check, others] of sharedCheckCandidates(observations, current, unshared)) {
		const confirmed = await confirmOpenHeads(input, others.slice(0, MAX_SHARED_CHECK_PROBES));
		if (confirmed.length + 1 < MIN_SHARED_CHECK_PULL_REQUESTS) continue;
		const { episode, created } = await deps.openEpisode(
			project.id,
			project.repo,
			check,
			openedAfter,
			await signatureOf(check),
		);
		if (created) await stampOpeningBaseHead(input, episode.id, deps);
		shared.add(check);
		if (!(await deps.claimEpisodeReport(episode.id))) {
			logger.info('shared check failure: already reported by another caller', {
				prNumber,
				headSha,
				check,
			});
			continue;
		}
		const affected = [current, ...confirmed];
		const diagnosed = await readSharedDiagnoses(input, affected, deps);
		const noRepair = repairWarranted(diagnosed.map(({ diagnosis }) => diagnosis))
			? null
			: summarizeNoRepairCause(diagnosed, affected, await readRerunCounts(input, affected, deps));
		await reportSharedCheckFailure(input, episode.id, check, affected, diagnosed, noRepair, deps);
		await startSharedCheckRepair(input, episode.id, check, affected, diagnosed, deps);
	}
	return shared;
}

/**
 * Drop each sighting made at or before its check's latest `rerun-passed`
 * resolution (issue #1491): a spaced re-run proved that failure transient, so a
 * head refused on its old red straight afterwards — while its own re-run is still
 * on its way — must not count those disproved sightings toward a fresh episode.
 * A sighting recorded since (this head's own, refreshed by this call) still counts.
 */
function sightingsSinceRerunPassed(
	observations: readonly CheckFailureObservation[],
	rerunPassed: ReadonlyMap<string, Date>,
): CheckFailureObservation[] {
	return observations.filter((observation) => {
		const resolvedAt = rerunPassed.get(observation.checkName);
		return !resolvedAt || observation.observedAt > resolvedAt;
	});
}

/** One check's #1474 failure signature on the head being noted, or `null` when it has none. */
type HeadSignatureReader = (check: string) => Promise<AdjudicatedFailureSignature | null>;

/**
 * The head's failure signature per check (issue #1492), read from the provider
 * on first use and at most once per call — so a head no episode with a signature
 * covers, and that opens none, costs no read. Each check's signature is the #1474
 * one (`failureSignatureOf`): the check's latest attempt and the first step it
 * failed in; `null` when the provider reports no steps. A read that throws gives
 * no signature, which keeps the episode's absorption as it was.
 */
function headSignatureReader(input: NoteAdjudicatedCheckFailuresInput): HeadSignatureReader {
	let attempts: Promise<CheckAttemptRunner[] | null> | undefined;
	const read = async (): Promise<CheckAttemptRunner[] | null> => {
		try {
			return await input.scm.describeFailedCheckAttempts(input.project, input.headSha);
		} catch (err) {
			logger.warn('shared check failure: could not read the failed attempts of this head', {
				prNumber: input.prNumber,
				headSha: input.headSha,
				error: describeError(err),
			});
			return null;
		}
	};
	return async (check) => {
		attempts ??= read();
		const found = await attempts;
		return found ? failureSignatureOf(found, [check]) : null;
	};
}

/**
 * Whether this head fails `episode`'s check differently from the failure the
 * episode opened on (issue #1492): both signatures are known and the head's
 * latest attempt failed in a concrete step other than the episode's — the #1474
 * comparison across heads (`failureMateriallyChanged`, `other-head`). Such a head
 * is a new failure the episode's report does not speak for, so it is diagnosed
 * per head — Respond-to-CI, then #1474's failure-change re-route — rather than
 * absorbed. With no signature on either side, or no step failing on either side
 * (a lost runner on this head or on the one that opened the episode), it is
 * absorbed as before.
 */
async function headFailsDifferently(
	input: NoteAdjudicatedCheckFailuresInput,
	episode: SharedCheckFailureEpisode,
	signatureOf: HeadSignatureReader,
): Promise<boolean> {
	if (!episode.failureSignature) return false;
	const signature = await signatureOf(episode.checkName);
	if (!signature || !failureMateriallyChanged(episode.failureSignature, signature, 'other-head')) {
		return false;
	}
	logger.info('shared check failure: this head fails the check differently — judging it per head', {
		prNumber: input.prNumber,
		headSha: input.headSha,
		check: episode.checkName,
		episodeOpenedAt: episode.openedAt.toISOString(),
		episodeFailure: episode.failureSignature,
		headFailure: signature,
	});
	return true;
}

/**
 * The failing checks whose standing episode this very pull request is the repair
 * of (issue #1489): they are neither recorded against that episode nor answered
 * as shared, so the repair's own red head stays on the per-head policy — and,
 * since nothing records it, Resolve problem's red-head leg does not skip it
 * either. Reads nothing from the provider unless such an episode stands; the task
 * is the one the pull request's head branch belongs to (`findTaskIdForPrBranch`).
 * A provider read that throws reaches the policy, which falls open to its per-head
 * behaviour for this head.
 */
async function checksThisPullRequestRepairs(
	input: NoteAdjudicatedCheckFailuresInput,
	checks: readonly string[],
	openedAfter: Date,
	deps: SharedCheckFailureDeps,
): Promise<Set<string>> {
	const { project, prNumber, headSha } = input;
	const repairs = await deps.findStandingEpisodeRepairTasks(
		project.id,
		project.repo,
		checks,
		openedAfter,
	);
	const repairing = new Set<string>();
	if (repairs.length === 0) return repairing;
	const pr = await input.scm.getPullRequest(project, Number(prNumber));
	const taskId = await deps.findTaskIdForPrBranch(project, pr.headBranch);
	if (!taskId) return repairing;
	for (const repair of repairs) {
		if (repair.repairTaskId === taskId) repairing.add(repair.checkName);
	}
	if (repairing.size > 0) {
		logger.info('shared check failure: this pull request is the repair — judging it per head', {
			prNumber,
			headSha,
			taskId,
			checks: [...repairing],
		});
	}
	return repairing;
}

/**
 * Record the base branch's head a new episode opened against (issue #1471), which
 * is what a later base-branch-health pass compares the base with. Best-effort:
 * a failed read or write leaves it `null`, and the next pass stamps it instead.
 */
async function stampOpeningBaseHead(
	input: NoteAdjudicatedCheckFailuresInput,
	episodeId: string,
	deps: SharedCheckFailureDeps,
): Promise<void> {
	const { project } = input;
	try {
		const baseHeadSha = await input.scm.getBranchHead(project, project.baseBranch, 'reviewer');
		if (baseHeadSha) await deps.stampEpisodeBaseHead(episodeId, baseHeadSha);
	} catch (err) {
		logger.warn('shared check failure: could not record the base head the episode opened on', {
			episodeId,
			baseBranch: project.baseBranch,
			error: describeError(err),
		});
	}
}

/**
 * The other heads still open on the head they were sighted on. One provider read
 * each; a read that fails drops that pull request (fail closed).
 */
async function confirmOpenHeads(
	input: NoteAdjudicatedCheckFailuresInput,
	others: readonly AffectedHead[],
): Promise<AffectedHead[]> {
	const confirmed: AffectedHead[] = [];
	for (const other of others) {
		try {
			const pr = await input.scm.getPullRequest(input.project, Number(other.prNumber));
			if (pr.state === 'open' && pr.headSha === other.headSha) confirmed.push(other);
		} catch (err) {
			logger.warn('shared check failure: could not read another pull request — not counting it', {
				prNumber: other.prNumber,
				headSha: other.headSha,
				error: describeError(err),
			});
		}
	}
	return confirmed;
}

/**
 * The once-only report: one structured error log and one durable `failed`
 * Respond-to-CI run anchored on the pull request whose sighting completed the
 * detection. Each write is best-effort and logs its own failure, on
 * `handToOperator`'s posture — the claim is already spent, so a failed write is
 * not retried.
 */
async function reportSharedCheckFailure(
	input: NoteAdjudicatedCheckFailuresInput,
	episodeId: string,
	check: string,
	affected: readonly AffectedHead[],
	diagnosed: readonly DiagnosedHead[],
	noRepair: string | null,
	deps: SharedCheckFailureDeps,
): Promise<void> {
	const { project, prNumber } = input;
	const runners = await describeSharedRunners(input, check, affected);
	const diagnoses = summarizeSharedDiagnoses(diagnosed);
	const prNumbers = affected.map((head) => head.prNumber);
	logger.error('shared check failure: one check fails on several approved pull requests', {
		projectId: project.id,
		repository: project.repo,
		check,
		pullRequests: affected.map((head) => ({ prNumber: head.prNumber, headSha: head.headSha })),
		...(runners ? { runners } : {}),
		...(diagnoses ? { diagnoses } : {}),
		...(noRepair ? { noRepair } : {}),
	});

	const heads = affected.map((head) => `#${head.prNumber} (${head.headSha})`).join(', ');
	try {
		await deps.createFailedRun({
			projectId: project.id,
			repository: project.repo,
			taskId: `${prNumber}-ci`,
			phase: 'respond-to-ci',
			prNumber,
			...(input.jobPayload ? { jobPayload: input.jobPayload } : {}),
			// The durable marker that this run is a deliberate hand-off, so Resolve
			// problem never attempts it (issue #1462).
			failureDiagnosis: operatorHandoffDiagnosis({
				kind: 'shared-check-failure',
				check,
				prNumbers,
				// Links the report to its episode, so the dashboard can show the
				// episode's base-branch repair (issue #1493).
				episodeId,
			}),
			error:
				`Shared check failure: check ${check} fails on ${affected.length} approved pull ` +
				`requests in ${project.repo} at once: ${heads}. SWARM's CI agent judged it unrelated ` +
				'to each of them, so SWARM reported it once here and stopped re-running it and ' +
				`notifying on those pull requests.${runners ? ` ${runners}` : ''}` +
				`${diagnoses ? ` ${diagnoses}` : ''}${noRepair ? ` ${noRepair}` : ''} Fix or de-flake the ` +
				"check on the base branch, or re-run a pull request's checks by hand — SWARM merges " +
				'an approved head once its checks pass.',
		});
	} catch (err) {
		logger.error('shared check failure: failed to record the report run', {
			prNumber,
			check,
			error: describeError(err),
		});
	}
}

/**
 * What SWARM's CI agent recorded on each affected head (issue #1488), in the
 * affected heads' order. A read that throws drops that head's diagnosis, on the
 * report's best-effort posture. Also read again for a retried repair's brief
 * (issue #1490, `./shared-check-repair-attempts.ts`).
 */
export async function readSharedDiagnoses(
	input: { project: ProjectConfig },
	affected: readonly AffectedHead[],
	deps: Pick<SharedCheckFailureDeps, 'findCiDiagnosisForHead'>,
): Promise<DiagnosedHead[]> {
	const { project } = input;
	const perHead: DiagnosedHead[] = [];
	for (const head of affected) {
		try {
			const diagnosis = await deps.findCiDiagnosisForHead(
				project.id,
				project.repo,
				head.prNumber,
				head.headSha,
			);
			if (diagnosis) perHead.push({ head, diagnosis });
		} catch (err) {
			logger.warn("shared check failure: could not read the CI agent's diagnosis", {
				prNumber: head.prNumber,
				headSha: head.headSha,
				error: describeError(err),
			});
		}
	}
	return perHead;
}

/** An affected head with what SWARM's CI agent recorded on it. */
export interface DiagnosedHead {
	head: AffectedHead;
	diagnosis: CiDiagnosis;
}

/** The most failing tests the report names. */
export const SHARED_DIAGNOSIS_TESTS_MAX = 10;

/** The longest excerpt of the CI agent's explanation the report quotes. */
export const SHARED_DIAGNOSIS_EXCERPT_MAX = 600;

const CAUSE_WORDING: Record<CiFailureCause, string> = {
	'pull-request': "the pull request's own changes",
	'base-branch': 'the base branch',
	environment: 'the CI environment',
	flaky: 'a flaky check',
};

/**
 * {@link readSharedDiagnoses}' wording, pure: the cause the CI agent attributed
 * the failure to (one sentence when every stated cause agrees, else per pull
 * request), the failing tests it named and an excerpt of its first explanation.
 * `null` when no head has a diagnosis, which leaves the report as it was.
 * Exported for tests.
 */
export function summarizeSharedDiagnoses(perHead: readonly DiagnosedHead[]): string | null {
	const [first] = perHead;
	if (!first) return null;
	const sentences: string[] = [];
	const withCause = perHead.filter(({ diagnosis }) => diagnosis.cause !== null);
	const causes = new Set(withCause.map(({ diagnosis }) => diagnosis.cause));
	const [onlyCause] = causes;
	if (causes.size === 1 && onlyCause) {
		sentences.push(
			`SWARM's CI agent attributed it to ${CAUSE_WORDING[onlyCause]} on ` +
				`${withCause.length === 1 ? 'one pull request' : `each of ${withCause.length} pull requests`}.`,
		);
	} else if (causes.size > 1) {
		const list = withCause
			.map(({ head, diagnosis }) => `#${head.prNumber}: ${diagnosis.cause}`)
			.join('; ');
		sentences.push(`SWARM's CI agent attributed it differently per pull request: ${list}.`);
	}
	const tests = [...new Set(perHead.flatMap(({ diagnosis }) => diagnosis.failingTests))];
	if (tests.length > 0) {
		const named = tests.slice(0, SHARED_DIAGNOSIS_TESTS_MAX).join(', ');
		const more =
			tests.length > SHARED_DIAGNOSIS_TESTS_MAX
				? ` and ${tests.length - SHARED_DIAGNOSIS_TESTS_MAX} more`
				: '';
		sentences.push(`Failing tests: ${named}${more}.`);
	}
	const excerpt = truncateText(first.diagnosis.summary.trim(), SHARED_DIAGNOSIS_EXCERPT_MAX);
	if (excerpt) sentences.push(`Its diagnosis on #${first.head.prNumber}: "${excerpt}"`);
	return sentences.join(' ');
}

/**
 * How many check re-runs SWARM requested on each affected approved head
 * (`checks_rerun_attempts`), for the no-repair report (issue #1490). A head whose
 * read throws, or that has no approval slot, is left out — best-effort.
 */
async function readRerunCounts(
	input: NoteAdjudicatedCheckFailuresInput,
	affected: readonly AffectedHead[],
	deps: SharedCheckFailureDeps,
): Promise<Map<string, number>> {
	const { project } = input;
	const counts = new Map<string, number>();
	for (const head of affected) {
		try {
			const slot = await deps.getApprovedHeadSlot({
				projectId: project.id,
				repository: project.repo,
				prNumber: head.prNumber,
				headSha: head.headSha,
			});
			if (slot) counts.set(head.prNumber, slot.checksRerunAttempts);
		} catch (err) {
			logger.warn('shared check failure: could not read the re-runs of an affected head', {
				prNumber: head.prNumber,
				headSha: head.headSha,
				error: describeError(err),
			});
		}
	}
	return counts;
}

/**
 * Why an episode gets no base-branch repair, and what SWARM tried instead
 * (issue #1490), pure: an environment cause is said to be outside the code (a
 * runner, the network or credentials); otherwise the CI agent named no cause, or
 * did not blame the base branch. What was tried is the check re-runs SWARM
 * requested on the affected heads (`reruns`, by pull request — a head missing from
 * it is not counted) and the CI agent's diagnoses. The caller passes it only when
 * {@link repairWarranted} does not hold. Exported for tests.
 */
export function summarizeNoRepairCause(
	diagnosed: readonly DiagnosedHead[],
	affected: readonly AffectedHead[],
	reruns: ReadonlyMap<string, number>,
): string {
	const causes = new Set(diagnosed.map(({ diagnosis }) => diagnosis.cause));
	const cause = causes.has('environment')
		? "The cause is outside the code: SWARM's CI agent attributed it to the CI environment " +
			'(a runner, the network or credentials), so SWARM files no code repair.'
		: diagnosed.length === 0 || [...causes].every((c) => c === null)
			? "SWARM's CI agent named no cause, so SWARM files no code repair."
			: "SWARM's CI agent did not attribute it to the base branch, so SWARM files no code repair.";
	const rerunTotal = [...reruns.values()].reduce((sum, n) => sum + n, 0);
	const rerunPart =
		reruns.size === 0
			? 'no check re-run it could count'
			: `${rerunTotal} check re-run${rerunTotal === 1 ? '' : 's'} across the affected pull requests`;
	const diagnosisPart = `its CI agent's diagnosis on ${diagnosed.length} of ${affected.length} pull request${affected.length === 1 ? '' : 's'}`;
	return `${cause} What SWARM tried: ${rerunPart}, and ${diagnosisPart}.`;
}

/**
 * Where each affected head's failed attempts of `check` ran, as one sentence per
 * head — and, when every attempt across them ran on one runner, that said plainly.
 * `null` when no attempt names a runner. A provider read that throws drops that
 * head's account.
 */
async function describeSharedRunners(
	input: NoteAdjudicatedCheckFailuresInput,
	check: string,
	affected: readonly AffectedHead[],
): Promise<string | null> {
	const perHead: { head: AffectedHead; attempts: CheckAttemptRunner[] }[] = [];
	for (const head of affected) {
		try {
			const attempts = await input.scm.describeFailedCheckAttempts(input.project, head.headSha);
			perHead.push({ head, attempts: attempts.filter((attempt) => attempt.check === check) });
		} catch (err) {
			logger.warn('shared check failure: could not read the runners of the failed attempts', {
				prNumber: head.prNumber,
				headSha: head.headSha,
				error: describeError(err),
			});
		}
	}
	return summarizeSharedRunners(perHead);
}

/** {@link describeSharedRunners}' wording, pure. Exported for tests. */
export function summarizeSharedRunners(
	perHead: readonly { head: AffectedHead; attempts: readonly CheckAttemptRunner[] }[],
): string | null {
	const all = perHead.flatMap(({ attempts }) => attempts);
	if (!all.some((attempt) => attempt.runner !== null)) return null;
	const accounts = perHead
		.filter(({ attempts }) => attempts.length > 0)
		.map(({ head, attempts }) => {
			const list = [...attempts]
				.sort((a, b) => a.attempt - b.attempt)
				.map(
					({ attempt, runner }) =>
						`attempt ${attempt} ${runner === null ? 'runner not reported' : `\`${runner}\``}`,
				)
				.join(', ');
			return `#${head.prNumber}: ${list}`;
		})
		.join('; ');
	const runners = new Set(all.map((attempt) => attempt.runner));
	const [onlyRunner] = runners;
	const allOnOne =
		all.length > 1 && runners.size === 1 && onlyRunner
			? ` All ${all.length} failed attempts ran on one runner, \`${onlyRunner}\`.`
			: '';
	return `The failed attempts ran on: ${accounts}.${allOnOne}`;
}

/**
 * Whether an episode's diagnoses warrant a base-branch repair (issue #1489): at
 * least one affected head's CI agent blamed the base branch, and none blamed the
 * CI environment — an environment fault is not something a code change on the
 * base branch repairs. A head with no stated cause neither warrants nor vetoes.
 * Pure.
 */
export function repairWarranted(diagnoses: readonly CiDiagnosis[]): boolean {
	const causes = new Set(diagnoses.map((diagnosis) => diagnosis.cause));
	return causes.has('base-branch') && !causes.has('environment');
}

/**
 * The hidden marker an episode's repair card carries, so a retry adopts rather than
 * duplicates it. One per attempt (issue #1490): the first keeps the bare episode id
 * it was filed with in issue #1489, a later one appends `:<attempt>`.
 */
export function sharedCheckRepairMarker(episodeId: string, attempt = 1): string {
	return swarmMarker('shared-check-repair', attempt === 1 ? episodeId : `${episodeId}:${attempt}`);
}

/** The most repair cards SWARM files for one episode — the first and one retry (issue #1490). */
export const MAX_SHARED_CHECK_REPAIR_ATTEMPTS = 2;

/** How each kind of failed repair attempt reads in a brief or report (issue #1490). */
export const REPAIR_FAILURE_WORDING: Record<SharedCheckRepairFailure, string> = {
	'implementation-failed': 'its Implementation failed',
	'pull-request-closed': 'its pull request was closed without merging',
	'review-cap': 'its pull request reached the review cap and was handed to the operator',
	'ci-fix-cap':
		'its pull request used every Respond-to-CI fix attempt and was handed to the operator',
	'approved-head-handed-off':
		'its pull request was approved but its checks stayed red, so it was handed to the operator',
	'still-failing-after-merge': 'its pull request merged, but the check kept failing',
};

/** One failed repair attempt in a sentence fragment, pure: "attempt 1 (task 900, PR #901): …". */
export function describeRepairAttempt(attempt: SharedCheckRepairAttempt): string {
	const pr = attempt.prNumber ? `PR #${attempt.prNumber}` : 'no pull request';
	return `attempt ${attempt.attempt} (task ${attempt.taskId}, ${pr}): ${REPAIR_FAILURE_WORDING[attempt.outcome]}`;
}

/** The most failing tests a repair card lists. */
export const REPAIR_BRIEF_TESTS_MAX = 50;

/** The hard rule every repair card carries, verbatim. */
export const REPAIR_NEVER_WEAKEN_RULE =
	"Make the check pass by fixing the code or the test's correctness; never skip, delete, " +
	'`.only`/`.skip`, loosen assertions or raise timeouts merely to pass.';

export interface RepairBriefInput {
	repository: string;
	baseBranch: string;
	/** The base branch's head when the repair was filed; `null` when it could not be read. */
	baseHeadSha: string | null;
	check: string;
	affected: readonly AffectedHead[];
	diagnosed: readonly DiagnosedHead[];
	episodeId: string;
	/** Which attempt this card is, 1-based (issue #1490); the first when omitted. */
	attempt?: number;
	/** The attempts that failed before this one, oldest first (issue #1490). */
	previousAttempts?: readonly SharedCheckRepairAttempt[];
}

/**
 * The repair card's title and description (issue #1489), pure: the check, the
 * failing tests the CI agent named (their union), each affected pull request with
 * its head and the CI agent's diagnosis, the base branch's current head, the hard
 * rule against weakening tests, and the marker that makes filing it idempotent.
 * A retry (issue #1490) is titled with its attempt and names each previous attempt
 * and how it ended, so the next agent does not repeat it.
 */
export function composeRepairBrief(input: RepairBriefInput): {
	title: string;
	description: string;
} {
	const { repository, baseBranch, baseHeadSha, check, affected, diagnosed, episodeId } = input;
	const attempt = input.attempt ?? 1;
	const previous = input.previousAttempts ?? [];
	const byPr = new Map(diagnosed.map(({ head, diagnosis }) => [head.prNumber, diagnosis]));
	const tests = [...new Set(diagnosed.flatMap(({ diagnosis }) => diagnosis.failingTests))];
	const testLines =
		tests.length === 0
			? ['- None named — reproduce the check on the base branch to find them.']
			: [
					...tests.slice(0, REPAIR_BRIEF_TESTS_MAX).map((test) => `- \`${test}\``),
					...(tests.length > REPAIR_BRIEF_TESTS_MAX
						? [`- …and ${tests.length - REPAIR_BRIEF_TESTS_MAX} more`]
						: []),
				];
	const prLines = affected.map((head) => {
		const diagnosis = byPr.get(head.prNumber);
		const prefix = `- #${head.prNumber} at \`${head.headSha}\``;
		if (!diagnosis) return `${prefix} — no diagnosis recorded`;
		const cause = diagnosis.cause ? CAUSE_WORDING[diagnosis.cause] : 'no cause stated';
		const excerpt = truncateText(diagnosis.summary.trim(), SHARED_DIAGNOSIS_EXCERPT_MAX);
		return `${prefix} — attributed to ${cause}${excerpt ? `: "${excerpt}"` : ''}`;
	});
	const base = baseHeadSha
		? `\`${baseBranch}\` at \`${baseHeadSha}\``
		: `\`${baseBranch}\` (its head could not be read when this card was filed)`;
	const description = [
		'### SWARM base-branch repair',
		'',
		`Check \`${check}\` fails on ${affected.length} approved pull requests in \`${repository}\` ` +
			"at once, and SWARM's CI agent attributed the failure to the base branch rather than to " +
			'those pull requests. Repair it on the base branch so they can merge. Start from the ' +
			'current base branch; once this repair merges, SWARM resumes the affected pull requests ' +
			'on the updated base.',
		'',
		`**Check:** \`${check}\``,
		'',
		`**Base branch:** ${base}`,
		'',
		'**Failing tests:**',
		...testLines,
		'',
		'**Affected pull requests:**',
		...prLines,
		'',
		...(previous.length > 0
			? [
					`**Previous attempts** (this is attempt ${attempt} of at most ` +
						`${MAX_SHARED_CHECK_REPAIR_ATTEMPTS}; do not repeat what did not work):`,
					...previous.map((failed) => `- ${describeRepairAttempt(failed)}`),
					'',
				]
			: []),
		`**Hard rule:** ${REPAIR_NEVER_WEAKEN_RULE}`,
		'',
		'---',
		SWARM_GENERATED_FOOTER,
		sharedCheckRepairMarker(episodeId, attempt),
	].join('\n');
	const title = `Repair check ${check} failing on the base branch`;
	return { title: attempt === 1 ? title : `${title} (attempt ${attempt})`, description };
}

/**
 * Start an episode's base-branch repair (issue #1489), once its report is written:
 * when the diagnoses warrant one ({@link repairWarranted}), claim the episode's
 * once-only repair, find or create its card, record the card and its task on the
 * episode, and start the card's Implementation.
 *
 * - **The card** is filed in the episode's repository, in `todo`, carrying the
 *   project's automation label. Its description carries
 *   {@link sharedCheckRepairMarker}, looked up first — the `acquireSplitChild`
 *   pattern (`../pipeline/planning.ts`) — so a creation whose response was lost is
 *   adopted rather than duplicated.
 * - **Implementation** is enqueued directly ({@link enqueueRepairImplementation}),
 *   because the board event SWARM's own creation produces is dropped by loop
 *   prevention. It cuts the ordinary worktree from the current base branch, and the
 *   consumer exempts it from the WIP limit by its recorded task (`./wip-limit.ts`).
 *
 * Best-effort: every failure is logged and swallowed, so neither the report nor
 * the policy's answer depends on it. A failure after the claim is not retried here
 * — the claim is spent, on the report's own posture.
 */
async function startSharedCheckRepair(
	input: NoteAdjudicatedCheckFailuresInput,
	episodeId: string,
	check: string,
	affected: readonly AffectedHead[],
	diagnosed: readonly DiagnosedHead[],
	deps: SharedCheckFailureDeps,
): Promise<void> {
	const { project } = input;
	const context = { projectId: project.id, repository: project.repo, episodeId, check };
	if (!repairWarranted(diagnosed.map(({ diagnosis }) => diagnosis))) {
		logger.info('shared check failure: the diagnoses do not blame the base branch — no repair', {
			...context,
			causes: diagnosed.map(({ head, diagnosis }) => ({
				prNumber: head.prNumber,
				cause: diagnosis.cause,
			})),
		});
		return;
	}
	try {
		if (!(await deps.claimEpisodeRepair(episodeId))) {
			logger.info('shared check failure: repair already started by another caller', context);
			return;
		}
		const baseHeadSha = await readBaseHead(input);
		const brief = composeRepairBrief({
			repository: project.repo,
			baseBranch: project.baseBranch,
			baseHeadSha,
			check,
			affected,
			diagnosed,
			episodeId,
		});
		await fileSharedCheckRepairCard(project, { episodeId, check, attempt: 1, ...brief }, deps);
	} catch (err) {
		logger.error('shared check failure: could not start the base-branch repair', {
			...context,
			error: describeError(err),
		});
	}
}

/** What {@link fileSharedCheckRepairCard} files. */
export interface RepairCardInput {
	episodeId: string;
	check: string;
	/** 1-based; picks the card's marker and the Implementation's dedup key. */
	attempt: number;
	title: string;
	description: string;
}

/**
 * File one repair attempt's card and start it (issues #1489, #1490): look the
 * attempt's marker up first and otherwise create the card in the episode's
 * repository, in `todo`, with the automation label; record the card and its task
 * on the episode; and enqueue its Implementation. Answers whether it started —
 * `false`, logged, when the card names no task in the repository. Throws what the
 * board, the database or the dispatch layer throws; the callers log it.
 */
export async function fileSharedCheckRepairCard(
	project: ProjectConfig,
	card: RepairCardInput,
	deps: Pick<
		SharedCheckFailureDeps,
		'repairBoard' | 'recordEpisodeRepair' | 'enqueueRepairImplementation'
	>,
): Promise<boolean> {
	const { episodeId, check, attempt, title, description } = card;
	const context = { projectId: project.id, repository: project.repo, episodeId, check, attempt };
	const board = deps.repairBoard(project);
	const marker = sharedCheckRepairMarker(episodeId, attempt);
	const existing = await board.findWorkItemByDescriptionMarker(marker, project.repo);
	const automationLabel = resolveAutomationLabel(project.pipeline);
	const item =
		existing ??
		(await board.createWorkItem({
			title,
			description,
			status: 'todo',
			labels: automationLabel ? [automationLabel] : [],
			repository: project.repo,
		}));
	const taskId = taskIdForRepository(item, project.repo);
	if (!taskId) {
		logger.error('shared check failure: the repair card names no task — not starting it', {
			...context,
			workItemId: item.id,
			url: item.url,
		});
		return false;
	}
	await deps.recordEpisodeRepair(episodeId, { workItemId: item.id, taskId });
	await deps.enqueueRepairImplementation(project, item.id, episodeId, attempt);
	logger.info('shared check failure: started a base-branch repair', {
		...context,
		workItemId: item.id,
		taskId,
		url: item.url,
		adopted: existing !== undefined,
	});
	return true;
}

/** The base branch's current head for the repair brief; `null` when it cannot be read. */
async function readBaseHead(input: NoteAdjudicatedCheckFailuresInput): Promise<string | null> {
	const { project } = input;
	try {
		return await input.scm.getBranchHead(project, project.baseBranch, 'reviewer');
	} catch (err) {
		logger.warn('shared check failure: could not read the base head for the repair brief', {
			baseBranch: project.baseBranch,
			error: describeError(err),
		});
		return null;
	}
}

/**
 * Enqueue the repair card's Implementation the way `selfEnqueueNextPhase`
 * (`../worker/consumer.ts`) starts a phase after a SWARM-authored board move: a
 * synthetic state change shaped by the provider's own adapter, driven through the
 * same trigger-match → authoritative re-read → dispatch path a board webhook takes,
 * so a card in `todo` starts Implementation. Deduplicated per episode and attempt
 * (the first attempt keeps issue #1489's `shared-check-repair:<episodeId>`), so a
 * repeat enqueues nothing. Throws what the dispatch layer throws.
 */
export async function enqueueRepairImplementation(
	project: ProjectConfig,
	workItemId: string,
	episodeId: string,
	attempt = 1,
): Promise<void> {
	const job: SwarmJob = {
		type: 'pm',
		providerId: project.pm.type,
		projectId: project.id,
		event: requireProjectPMAdapter(project).synthesizeStateChange(project, workItemId),
		repository: project.repo,
	};
	await createAndPublishDispatch({
		projectId: project.id,
		jobPayload: job,
		dedupKey:
			attempt === 1
				? `shared-check-repair:${episodeId}`
				: `shared-check-repair:${episodeId}:${attempt}`,
		priority: priorityFor(job) ?? 0,
		source: 'synthetic',
	});
}

/** The reads and writes {@link resumeSharedCheckFailures} makes, injectable for tests. */
export interface SharedCheckResumeDeps {
	listStandingEpisodesForRepository: typeof listStandingEpisodesForRepository;
	stampEpisodeBaseHead: typeof stampEpisodeBaseHead;
	resolveEpisode: typeof resolveEpisode;
	listEpisodeAffectedHeads: typeof listEpisodeAffectedHeads;
	getApprovedHeadSlot: typeof getApprovedHeadSlot;
	/** The spaced re-runs (issue #1491). */
	claimEpisodeRerun: typeof claimEpisodeRerun;
	releaseEpisodeRerun: typeof releaseEpisodeRerun;
	recordEpisodeRerunResult: typeof recordEpisodeRerunResult;
	claimEpisodeRerunPassedHead: typeof claimEpisodeRerunPassedHead;
	releaseEpisodeRerunPassedHead: typeof releaseEpisodeRerunPassedHead;
	runAsPullRequestOperator: typeof runAsPullRequestOperator;
	releaseReviewDispatch: typeof releaseReviewDispatch;
}

const defaultResumeDeps: SharedCheckResumeDeps = {
	listStandingEpisodesForRepository: (projectId, repository, openedAfter) =>
		listStandingEpisodesForRepository(projectId, repository, openedAfter),
	stampEpisodeBaseHead: (episodeId, baseHeadSha) => stampEpisodeBaseHead(episodeId, baseHeadSha),
	resolveEpisode: (episodeId, resolution) => resolveEpisode(episodeId, resolution),
	listEpisodeAffectedHeads: (projectId, repository, checkName, since) =>
		listEpisodeAffectedHeads(projectId, repository, checkName, since),
	getApprovedHeadSlot: (key) => getApprovedHeadSlot(key),
	claimEpisodeRerun: (episodeId, expectedCount, head) =>
		claimEpisodeRerun(episodeId, expectedCount, head),
	releaseEpisodeRerun: (before) => releaseEpisodeRerun(before),
	recordEpisodeRerunResult: (episodeId, rerunCount, result) =>
		recordEpisodeRerunResult(episodeId, rerunCount, result),
	claimEpisodeRerunPassedHead: (episodeId, head) => claimEpisodeRerunPassedHead(episodeId, head),
	releaseEpisodeRerunPassedHead: (episodeId, head) =>
		releaseEpisodeRerunPassedHead(episodeId, head),
	runAsPullRequestOperator: (project, prNumber, fn) =>
		runAsPullRequestOperator(project, prNumber, fn),
	releaseReviewDispatch: (key) => releaseReviewDispatch(key),
};

/** One affected head handed to merge automation, as {@link ResumeSharedCheckFailuresInput.resumeMerge} takes it. */
export interface ResumeAffectedHead extends AffectedHead {
	episodeId: string;
	project: ProjectConfig;
}

export interface ResumeSharedCheckFailuresInput {
	/** Scoped to the repository whose base branch was just read. */
	project: ProjectConfig;
	/** The reads the resume makes, and the spaced re-run's request and verdict (issue #1491). */
	scm: Pick<SCMProvider, 'getPullRequest' | 'getAggregateCheckStatus' | 'rerunFailedChecks'>;
	/** The base branch's head this pass read. */
	baseHeadSha: string;
	/** Whether this pass read the base branch red — a red base resumes nothing. */
	baseRed: boolean;
	/**
	 * Merge automation's resume (`resumeMergeAutomationAfterBaseAdvance`,
	 * `src/worker/merge-automation.ts`) — injected by the sweep rather than imported,
	 * since merge automation already depends on this module through the approved-head
	 * re-run policy (the type-only import above is erased at runtime). Expected never
	 * to throw: a failure comes back as `failed`, which — like `dispatch-active` —
	 * leaves the head unsettled, so the episode keeps standing and the next pass
	 * tries it again.
	 */
	resumeMerge: (head: ResumeAffectedHead) => Promise<MergeResumeResult>;
}

/**
 * The answers that leave an affected head for the next pass rather than settling
 * it: the dispatch could not be written, or the approving run still has one due
 * (which may yet be refused without the resume flag).
 */
const UNSETTLED_RESUME_RESULTS: ReadonlySet<MergeResumeResult> = new Set([
	'failed',
	'dispatch-active',
]);

/**
 * The base-branch-health sweep's half of a shared check failure (issue #1471):
 * for each standing episode of this repository —
 *
 * - no base head recorded yet → record this one, and resume nothing;
 * - the base head is still the recorded one → the spaced re-runs (issue #1491,
 *   {@link advanceSpacedRerun}): request the one that is due, or read the verdict
 *   of the one requested, and resolve `rerun-passed` when it passed;
 * - the base moved on but is red → nothing: base-blocked attribution (issue #873)
 *   owns a red base, and the episode keeps standing;
 * - the base moved on and is not red → try each affected approved pull request
 *   once more ({@link resumeAffectedHeads}), and only once every head is settled
 *   resolve the episode `base-advanced`. Resuming first is what keeps a transient
 *   failure (a provider read, a dispatch write, the affected-heads read itself)
 *   from losing a head for good: the episode keeps standing and the next pass
 *   retries, while `merge-resume:<episodeId>:<reviewRunId>` keeps a head already
 *   resumed — by an earlier pass, or a concurrent one — from being resumed again.
 *   The retries are bounded by the episode's own age: past
 *   {@link SHARED_CHECK_EPISODE_MAX_AGE_MS} it no longer stands.
 *
 * Never throws: each episode is handled on its own and a failure is logged, so
 * the sweep pass carries on.
 */
export async function resumeSharedCheckFailures(
	input: ResumeSharedCheckFailuresInput,
	deps: SharedCheckResumeDeps = defaultResumeDeps,
): Promise<void> {
	const { project, baseHeadSha } = input;
	let episodes: StandingSharedCheckFailureEpisode[];
	try {
		episodes = await deps.listStandingEpisodesForRepository(
			project.id,
			project.repo,
			new Date(Date.now() - SHARED_CHECK_EPISODE_MAX_AGE_MS),
		);
	} catch (err) {
		logger.warn('shared check failure: could not read the standing episodes', {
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
			baseHeadSha,
		};
		try {
			if (episode.baseHeadSha === null) {
				await deps.stampEpisodeBaseHead(episode.id, baseHeadSha);
				continue;
			}
			if (episode.baseHeadSha === baseHeadSha) {
				await advanceSpacedRerun(input, episode, deps);
				continue;
			}
			if (input.baseRed) {
				logger.debug('shared check failure: the base moved on but is red — episode stands', {
					...context,
					episodeBaseHeadSha: episode.baseHeadSha,
				});
				continue;
			}
			logger.info('shared check failure: the base advanced — resuming affected heads', {
				...context,
				episodeBaseHeadSha: episode.baseHeadSha,
			});
			if (!(await resumeAffectedHeads(input, episode, deps))) {
				logger.warn(
					'shared check failure: an affected head could not be settled — episode stands, retrying next pass',
					context,
				);
				continue;
			}
			if (await deps.resolveEpisode(episode.id, 'base-advanced')) {
				logger.info('shared check failure: resolved base-advanced', context);
			}
		} catch (err) {
			logger.warn('shared check failure: could not act on a standing episode this pass', {
				...context,
				error: describeError(err),
			});
		}
	}
}

/**
 * Try each head an episode covered once more, before it is resolved
 * `base-advanced`: only a pull request still open on the very head it was sighted
 * failing on (one provider read), and only one SWARM has not already handed to the
 * operator — the #1128 notice is the operator's, not something a base push undoes.
 *
 * Each qualifying head is handed to `resumeHead` — merge automation's resume
 * ({@link resumeHeadMerge}) by default; the `rerun-passed` path passes its own
 * ({@link evaluateSpacedRerun}).
 *
 * Answers whether every head is **settled** — resumed, already resumed, closed,
 * moved to another head, handed to the operator, or with no stopped approval to
 * resume — so the caller may resolve the episode. A head whose read throws, or
 * that `resumeHead` answers unsettled, is unsettled: the loop still carries on to
 * the other heads, but the episode keeps standing for the next pass. A throw from
 * reading the affected heads themselves reaches the caller, which leaves the
 * episode standing too.
 */
async function resumeAffectedHeads(
	input: ResumeSharedCheckFailuresInput,
	episode: StandingSharedCheckFailureEpisode,
	deps: SharedCheckResumeDeps,
	resumeHead: (head: ResumeAffectedHead) => Promise<boolean> = (head) =>
		resumeHeadMerge(input, head),
): Promise<boolean> {
	const { project } = input;
	let settled = true;
	const heads = await deps.listEpisodeAffectedHeads(
		project.id,
		project.repo,
		episode.checkName,
		new Date(episode.openedAt.getTime() - SHARED_CHECK_WINDOW_MS),
	);
	for (const head of heads) {
		const context = { episodeId: episode.id, prNumber: head.prNumber, headSha: head.headSha };
		try {
			const pr = await input.scm.getPullRequest(project, Number(head.prNumber), 'reviewer');
			if (pr.state !== 'open' || pr.headSha !== head.headSha) {
				logger.debug('shared check failure: affected pull request moved on — not resuming', {
					...context,
					state: pr.state,
					currentHeadSha: pr.headSha,
				});
				continue;
			}
			const slot = await deps.getApprovedHeadSlot({
				projectId: project.id,
				repository: project.repo,
				prNumber: head.prNumber,
				headSha: head.headSha,
			});
			if (slot?.operatorNotifiedAt) {
				logger.debug('shared check failure: head already handed to the operator — not resuming', {
					...context,
				});
				continue;
			}
			if (!(await resumeHead({ ...head, episodeId: episode.id, project }))) settled = false;
		} catch (err) {
			logger.warn('shared check failure: could not resume an affected pull request', {
				...context,
				error: describeError(err),
			});
			settled = false;
		}
	}
	return settled;
}

/**
 * Hand one affected head to merge automation's resume; answers whether it is
 * settled — anything but `failed` / `dispatch-active`.
 */
async function resumeHeadMerge(
	input: ResumeSharedCheckFailuresInput,
	head: ResumeAffectedHead,
): Promise<boolean> {
	const result = await input.resumeMerge(head);
	if (!UNSETTLED_RESUME_RESULTS.has(result)) return true;
	logger.warn('shared check failure: affected pull request not resumed this pass', {
		episodeId: head.episodeId,
		prNumber: head.prNumber,
		headSha: head.headSha,
		result,
	});
	return false;
}

/**
 * Try one affected head once more after a spaced re-run passed on *another* head
 * (issue #1491). The base has not moved, so merge automation's resume alone would
 * find this head up to date and still red — the check was only re-run on the
 * representative — and refuse it again. So the episode's check is re-run here too,
 * as the head's operator, and the head's PR+SHA claim released, exactly as for the
 * representative: its green `checks` event then re-arms its merge.
 *
 * At most once per (episode, pull request, head): the re-run is claimed first
 * ({@link claimEpisodeRerunPassedHead}), and a head an earlier pass already re-ran
 * answers settled without asking the provider again — so a pass retrying another
 * head that stayed unsettled never re-runs CI on this one a second time. The claim
 * is kept only when the re-run was `requested`; any other answer hands it back.
 *  - `provider-error` → unsettled: the verdict stays awaited and the next pass
 *    tries again;
 *  - `requested` → settled;
 *  - anything else (`nothing-to-rerun` — no check is red on it any more —,
 *    `unsupported`, no operator to re-run as) → merge automation's resume, as
 *    `base-advanced` does: a green head merges, and one still red is refused into
 *    the per-head policy, which the resolved episode's sightings cannot pull back
 *    into a fresh episode ({@link noteAdjudicatedCheckFailures}).
 */
async function rerunAffectedHead(
	input: ResumeSharedCheckFailuresInput,
	head: ResumeAffectedHead,
	deps: SharedCheckResumeDeps,
): Promise<boolean> {
	const context = { episodeId: head.episodeId, prNumber: head.prNumber, headSha: head.headSha };
	const key = { prNumber: head.prNumber, headSha: head.headSha };
	if (!(await deps.claimEpisodeRerunPassedHead(head.episodeId, key))) {
		logger.debug(
			'shared check failure: the passed shared check was already re-run on this head — settled',
			context,
		);
		return true;
	}
	const outcome = await rerunHeadAsOperator(input, head, deps);
	if (outcome.status !== 'requested') {
		await deps.releaseEpisodeRerunPassedHead(head.episodeId, key);
	}
	if (outcome.status === 'provider-error') {
		logger.warn(
			'shared check failure: could not re-run the check on an affected head — retrying next pass',
			{ ...context, error: outcome.message },
		);
		return false;
	}
	if (outcome.status === 'requested') {
		await deps.releaseReviewDispatch(
			buildReviewDispatchKey(input.project.repo, head.prNumber, head.headSha),
		);
		logger.info('shared check failure: re-ran the passed shared check on an affected head', {
			...context,
			rerunChecks: outcome.checks,
		});
		return true;
	}
	return resumeHeadMerge(input, head);
}

/**
 * When each spaced re-run of an episode's check falls due (issue #1491), indexed
 * by the re-runs already claimed and measured from the episode's opening — the one
 * instant every pass agrees on: about 1 h, 3 h and 6 h in. The sweep's own
 * five-minute cadence is the granularity. Coded rather than configured, on
 * `APPROVED_HEAD_RERUN_GAPS_MS`' precedent.
 */
export const SPACED_RERUN_OFFSETS_MS = [
	1 * 60 * 60 * 1000,
	3 * 60 * 60 * 1000,
	6 * 60 * 60 * 1000,
] as const;

/** How many spaced re-runs an episode gets — derived, so the schedule and the bound agree. */
export const MAX_SPACED_RERUNS = SPACED_RERUN_OFFSETS_MS.length;

/** The episode facts the spaced re-runs read. */
export type SpacedRerunState = Pick<
	StandingSharedCheckFailureEpisode,
	'openedAt' | 'rerunCount' | 'lastRerunAt' | 'rerunHeadSha' | 'lastRerunResult'
>;

/** When the episode's next spaced re-run falls due, or `null` once every one is claimed. Pure. */
export function nextSpacedRerunDue(
	episode: Pick<SpacedRerunState, 'openedAt' | 'rerunCount'>,
): Date | null {
	const offset = SPACED_RERUN_OFFSETS_MS[episode.rerunCount];
	return offset === undefined ? null : new Date(episode.openedAt.getTime() + offset);
}

/**
 * What a pass does about an episode's spaced re-runs at `now` (issue #1491), pure:
 *  - `settling` — a re-run awaits its verdict but was requested inside
 *    `RERUN_SETTLE_MS`, so a read now may still report the state before it;
 *  - `evaluate` — a re-run awaits its verdict and has had time to start: read it;
 *  - `request` — none awaits a verdict and the next is due;
 *  - `none` — the next is not due yet, or every one is spent.
 * A re-run awaiting its verdict holds back the next one, however late it runs.
 */
export function spacedRerunStep(
	episode: SpacedRerunState,
	now: Date,
): 'settling' | 'evaluate' | 'request' | 'none' {
	if (episode.rerunHeadSha !== null && episode.lastRerunResult === null) {
		const at = episode.lastRerunAt;
		return at && now.getTime() - at.getTime() < RERUN_SETTLE_MS ? 'settling' : 'evaluate';
	}
	const due = nextSpacedRerunDue(episode);
	return due !== null && now.getTime() >= due.getTime() ? 'request' : 'none';
}

/**
 * The spaced re-runs' step for one episode whose base has not moved (issue
 * #1491) — see {@link spacedRerunStep}. Never throws: a failure is logged and the
 * episode is left as it is for the next pass.
 */
async function advanceSpacedRerun(
	input: ResumeSharedCheckFailuresInput,
	episode: StandingSharedCheckFailureEpisode,
	deps: SharedCheckResumeDeps,
): Promise<void> {
	const step = spacedRerunStep(episode, new Date());
	try {
		if (step === 'request') await requestSpacedRerun(input, episode, deps);
		else if (step === 'evaluate') await evaluateSpacedRerun(input, episode, deps);
	} catch (err) {
		logger.warn('shared check failure: the spaced re-run could not proceed this pass', {
			projectId: input.project.id,
			repository: input.project.repo,
			episodeId: episode.id,
			check: episode.checkName,
			step,
			error: describeError(err),
		});
	}
}

/**
 * Request the episode's due spaced re-run on its representative head
 * ({@link pickSpacedRerunHead}). The attempt is claimed first, so a concurrent
 * pass requests it once. Then:
 *  - `provider-error` (or a provider that throws) — nothing was asked, so the
 *    claim is handed back and the next pass tries again;
 *  - `requested` — the head's PR+SHA claim is released, as the approved-head
 *    policy does after its own re-run, so the re-run's green `checks` event is
 *    decided and re-arms that head's merge rather than being dropped as a repeat;
 *  - anything else (`nothing-to-rerun`, `unsupported`, no operator to re-run as) —
 *    the attempt stays spent and its verdict is read from the head as it stands,
 *    so a check someone already re-ran by hand still counts, and a provider that
 *    cannot re-run at all spends the bounded attempts rather than retrying forever.
 */
async function requestSpacedRerun(
	input: ResumeSharedCheckFailuresInput,
	episode: StandingSharedCheckFailureEpisode,
	deps: SharedCheckResumeDeps,
): Promise<void> {
	const { project } = input;
	const attempt = episode.rerunCount + 1;
	const context = { episodeId: episode.id, check: episode.checkName, attempt };
	const head = await pickSpacedRerunHead(input, episode, deps);
	if (!head) {
		logger.info('shared check failure: no affected head to re-run the check on this pass', context);
		return;
	}
	const headContext = { ...context, prNumber: head.prNumber, headSha: head.headSha };
	if (!(await deps.claimEpisodeRerun(episode.id, episode.rerunCount, head))) {
		logger.debug(
			'shared check failure: this spaced re-run was just claimed by another pass',
			headContext,
		);
		return;
	}
	const outcome = await rerunHeadAsOperator(input, head, deps);
	if (outcome.status === 'provider-error') {
		await deps.releaseEpisodeRerun(episode);
		logger.warn('shared check failure: could not request the spaced re-run — retrying next pass', {
			...headContext,
			error: outcome.message,
		});
		return;
	}
	if (outcome.status === 'requested') {
		await deps.releaseReviewDispatch(
			buildReviewDispatchKey(project.repo, head.prNumber, head.headSha),
		);
		logger.info('shared check failure: re-ran the shared check on a representative head', {
			...headContext,
			maxAttempts: MAX_SPACED_RERUNS,
			rerunChecks: outcome.checks,
		});
		return;
	}
	logger.warn(
		'shared check failure: the provider did not re-run the check — its verdict is read from the head as it stands',
		{
			...headContext,
			status: outcome.status,
			...('message' in outcome ? { reason: outcome.message } : {}),
		},
	);
}

/**
 * Re-run a head's failed checks as the operator whose worker produced its pull
 * request — a write made for the author (issue #1249), the approved-head policy's
 * own call. Never throws: no operator to re-run as answers `unsupported`, and a
 * provider that throws despite its contract answers `provider-error`.
 */
async function rerunHeadAsOperator(
	input: ResumeSharedCheckFailuresInput,
	head: AffectedHead,
	deps: SharedCheckResumeDeps,
): Promise<RerunFailedChecksOutcome> {
	const { project } = input;
	try {
		return await deps.runAsPullRequestOperator(project, head.prNumber, async (operator) => {
			const answer = await input.scm.rerunFailedChecks(project, head.headSha, 'implementer');
			return answer.status === 'provider-error'
				? { ...answer, message: attributedToOperator(answer.message, operator) }
				: answer;
		});
	} catch (err) {
		return err instanceof PullRequestOperatorUnavailableError
			? { status: 'unsupported', message: err.message }
			: { status: 'provider-error', message: describeError(err) };
	}
}

/**
 * The representative head a spaced re-run is requested on: the newest affected
 * head (the latest sighting first) still open on the head it was sighted on and
 * not already handed to the operator. One provider read per head tried; a read
 * that throws skips that head. `undefined` when none qualifies.
 */
async function pickSpacedRerunHead(
	input: ResumeSharedCheckFailuresInput,
	episode: StandingSharedCheckFailureEpisode,
	deps: SharedCheckResumeDeps,
): Promise<AffectedHead | undefined> {
	const { project } = input;
	const heads = await deps.listEpisodeAffectedHeads(
		project.id,
		project.repo,
		episode.checkName,
		new Date(episode.openedAt.getTime() - SHARED_CHECK_WINDOW_MS),
	);
	for (const head of heads) {
		try {
			const pr = await input.scm.getPullRequest(project, Number(head.prNumber), 'reviewer');
			if (pr.state !== 'open' || pr.headSha !== head.headSha) continue;
			const slot = await deps.getApprovedHeadSlot({
				projectId: project.id,
				repository: project.repo,
				prNumber: head.prNumber,
				headSha: head.headSha,
			});
			if (slot?.operatorNotifiedAt) continue;
			return head;
		} catch (err) {
			logger.warn('shared check failure: could not read an affected head for the spaced re-run', {
				episodeId: episode.id,
				prNumber: head.prNumber,
				headSha: head.headSha,
				error: describeError(err),
			});
		}
	}
	return undefined;
}

/**
 * Read the verdict of the spaced re-run awaiting one, off the re-run head's own
 * checks — by commit, not through its pull request, which the green re-run's own
 * merge re-arm may already have merged — decided with the repository's check
 * policy exactly as `probeRedHead` decides a head:
 *  - still running (`defer`), or the read failed → nothing; the next pass reads it;
 *  - the episode's check failed → recorded `failed`, and the episode keeps
 *    standing for the next attempt (a *different* failure is not judged here);
 *  - otherwise the check passed → every affected head is tried once more
 *    ({@link resumeAffectedHeads}): the re-run head through merge automation's
 *    resume (the same `merge-resume:<episodeId>:<reviewRunId>` once-only key
 *    `base-advanced` uses), every other one by re-running the check on it too
 *    ({@link rerunAffectedHead}) — on an unmoved base the resume alone would
 *    refuse it again. Only once every head is settled is the verdict recorded
 *    `passed` and the episode resolved `rerun-passed` — an unsettled head leaves
 *    the verdict awaited, so the next pass reads it again and retries.
 */
async function evaluateSpacedRerun(
	input: ResumeSharedCheckFailuresInput,
	episode: StandingSharedCheckFailureEpisode,
	deps: SharedCheckResumeDeps,
): Promise<void> {
	const { project } = input;
	const headSha = episode.rerunHeadSha;
	if (headSha === null) return;
	const prNumber = episode.rerunPrNumber ?? '';
	const context = {
		episodeId: episode.id,
		check: episode.checkName,
		attempt: episode.rerunCount,
		prNumber,
		headSha,
	};
	let status: Awaited<ReturnType<SCMProvider['getAggregateCheckStatus']>>;
	try {
		status = await input.scm.getAggregateCheckStatus(project, headSha, 'reviewer');
	} catch (err) {
		logger.warn('shared check failure: could not read the spaced re-run — retrying next pass', {
			...context,
			error: describeError(err),
		});
		return;
	}
	const decision = decideAggregateCheckOutcome(
		status,
		prNumber,
		project.reviewChecks ?? 'required',
	);
	if (decision.action === 'defer') {
		logger.debug('shared check failure: the spaced re-run is still running', context);
		return;
	}
	if (decision.action === 'respond-to-ci' && decision.failedChecks.includes(episode.checkName)) {
		await deps.recordEpisodeRerunResult(episode.id, episode.rerunCount, 'failed');
		logger.info('shared check failure: the spaced re-run failed again — episode stands', {
			...context,
			remaining: MAX_SPACED_RERUNS - episode.rerunCount,
		});
		return;
	}
	logger.info('shared check failure: the spaced re-run passed — resuming affected heads', context);
	const resumeHead = (head: ResumeAffectedHead) =>
		head.prNumber === prNumber && head.headSha === headSha
			? resumeHeadMerge(input, head)
			: rerunAffectedHead(input, head, deps);
	if (!(await resumeAffectedHeads(input, episode, deps, resumeHead))) {
		logger.warn(
			'shared check failure: an affected head could not be settled — episode stands, retrying next pass',
			context,
		);
		return;
	}
	await deps.recordEpisodeRerunResult(episode.id, episode.rerunCount, 'passed');
	if (await deps.resolveEpisode(episode.id, 'rerun-passed')) {
		logger.info('shared check failure: resolved rerun-passed', context);
	}
}
