import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/db/repositories/runsRepository.js', async (importOriginal) => ({
	// `isRetryPendingStatus` is a pure predicate over the status vocabulary, so the
	// real one is kept: stubbing it would let the router and the repository disagree
	// about which statuses are retry-pending.
	...(await importOriginal<typeof import('@/db/repositories/runsRepository.js')>()),
	listRunsFromDb: vi.fn(),
	listTaskActivitySince: vi.fn(),
	getRunByIdFromDb: vi.fn(),
	// `stats`'s two grouped counts (issue #1345).
	countRunsByStatusAndPhase: vi.fn(),
	countMergedPullRequestsByRepository: vi.fn(),
	// `prStatus`'s Review-run read (issue #1342).
	getLatestCompletedReviewRunForPullRequest: vi.fn(),
	// `wip`'s capped-Review-run read (issue #1379).
	getCompletedReviewRunForOrdinal: vi.fn(),
	// `closeMergedWorkItem`'s recorded-branch lookup (issue #1351); `undefined` decodes the branch.
	findTaskIdForStoredTaskBranch: vi.fn(),
	getRunLogsFromDb: vi.fn(),
	getRunOutputEvents: vi.fn(),
	markRunUserTerminated: vi.fn(),
	cancelDeferredRunInDb: vi.fn(),
	recordRunCleanupBlocked: vi.fn(),
	// `getById`'s Resolve problem attempts read (issue #1395).
	listResolveProblemAttempts: vi.fn(async () => []),
	// `wip`'s Resolve problem attempts on waiting holders (issue #1428).
	listResolveProblemAttemptsForHolders: vi.fn(async () => []),
}));

// The attempt history (issue #1400): what `getAttempts` reads and what Retry now
// marks before its dispatch can be claimed.
vi.mock('@/db/repositories/runAttemptsRepository.js', () => ({
	listRunAttempts: vi.fn(),
	recordNextAttemptTrigger: vi.fn(),
	clearNextAttemptTrigger: vi.fn(),
}));

vi.mock('@/db/repositories/projectsRepository.js', () => ({
	findProjectRecordByIdFromDb: vi.fn(),
	getProjectByIdFromDb: vi.fn(),
	listAllProjectRecordsFromDb: vi.fn(),
	listAllProjectsFromDb: vi.fn(),
}));

// The review-verdict ledger read `getById` resolves `reviewCapSpent` from (issue
// #1038). Only the read is stubbed: the module's pure cap predicates
// (`isReviewAllowanceSpent`, `isLastPermittedVerdict`) and `REVIEW_VERDICT_CAP`
// stay real, for the reason `isRetryPendingStatus` does above — a stubbed copy of
// the writer's own arithmetic could drift from it.
vi.mock('@/db/repositories/reviewVerdictsRepository.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/db/repositories/reviewVerdictsRepository.js')>()),
	listActiveReviewSlotsForPullRequest: vi.fn(),
}));

// The `stalled_dismissals` read `stalled` folds in and the upsert `dismissStalled`
// makes (issue #880).
vi.mock('@/db/repositories/stalledDismissalsRepository.js', () => ({
	listStalledDismissals: vi.fn(),
	recordStalledDismissal: vi.fn(),
}));

// The shared-check-failure episode reads `getById` and `wip` resolve a report's
// base-branch repair from (issue #1493).
vi.mock('@/db/repositories/sharedCheckFailuresRepository.js', () => ({
	listSharedCheckReportEpisodeIds: vi.fn(),
	readEpisodeRepairs: vi.fn(),
}));

// The `wip_slots` read `wip` and the Queue's `wip-limit` rows fold in (issue #1192).
vi.mock('@/db/repositories/wipSlotsRepository.js', () => ({
	listWipSlots: vi.fn(),
}));

// The GitWorktreeManager constructor is harmless (stores config), but its methods
// touch git/Redis — the settlement decision is mocked at its own boundary.
vi.mock('@/worktree/termination-cleanup.js', () => ({
	reconcileTerminatedWorktree: vi.fn(),
}));

vi.mock('@/identity/membership-service.js', () => ({
	getMembership: vi.fn(),
	listAccessibleProjectIds: vi.fn(),
}));

// The attribution lookups `getById` resolves (issue #446) and the batched
// machine-name lookup `list` resolves (issue #523), mocked at their own module
// boundaries like every other repository/service read in this file.
vi.mock('@/identity/worker-service.js', () => ({
	getWorker: vi.fn(),
	getWorkers: vi.fn(),
}));

vi.mock('@/db/repositories/usersRepository.js', () => ({
	getUserById: vi.fn(),
}));

// Only the reads are stubbed; the module's own state vocabulary
// (`WAITING_DISPATCH_STATES`, which `getById`'s pending-request resolution
// narrows on — issue #561) is kept real for the same reason
// `isRetryPendingStatus` is above: a stubbed copy could drift from it.
vi.mock('@/db/repositories/dispatchesRepository.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/db/repositories/dispatchesRepository.js')>()),
	getActiveDispatchByRunId: vi.fn(),
	countWipLimitWaitsByRepository: vi.fn(),
	// `wip`'s queued Resolve problem attempts (issue #1428).
	listActiveDispatchesByDedupKeys: vi.fn(async () => []),
	getDispatchById: vi.fn(),
	hasActiveDispatchForCoalesceKeys: vi.fn(),
	listActiveDispatchTaskRefs: vi.fn(),
	listDependencyWaits: vi.fn(),
	listWaitingDispatches: vi.fn(),
	reopenDispatchForManualRetry: vi.fn(),
	takeOverStaleDispatchForManualRetry: vi.fn(),
}));

// The stale-claim judgement (issue #1017) has its own coverage in
// `tests/unit/dispatch/claim-liveness.test.ts`. Stubbed at its own module boundary so
// these tests stay a wiring check: which verdict produces which write, and which
// produces which refusal.
vi.mock('@/dispatch/claim-liveness.js', () => ({
	classifyDispatchClaim: vi.fn(),
}));

// Only the reset *service* is stubbed; its real `RunResetError` is kept so the
// router's refusal → tRPC-code mapping is exercised against the actual class.
vi.mock('@/dispatch/run-reset.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/dispatch/run-reset.js')>()),
	resetRun: vi.fn(),
}));

// Same treatment for the "Force re-review" service (issue #511): only the
// service is stubbed, its real `ForceReReviewError` kept for the mapping.
vi.mock('@/dispatch/force-re-review.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/dispatch/force-re-review.js')>()),
	forceReReview: vi.fn(),
	previewForceReReview: vi.fn(),
}));

vi.mock('@/dispatch/dispatcher.js', () => ({
	cancelDispatchAndWake: vi.fn(),
	cancelDispatchForRun: vi.fn(),
	createAndPublishDispatch: vi.fn(),
	promoteDependencyWaits: vi.fn(),
	publishDispatchWakeUp: vi.fn(),
	scheduleCoalescedDispatch: vi.fn(),
}));

vi.mock('@/integrations/pm/registry.js', () => ({
	getPMProvider: vi.fn(),
	requireProjectPMProvider: vi.fn(),
}));

// Put back's WIP-slot release (issue #1185) has its own coverage in
// `tests/unit/dispatch/wip-limit-promotion.test.ts`; here only *whether* and *with what*.
vi.mock('@/dispatch/wip-limit.js', () => ({
	releasePutBackTicketSlot: vi.fn(),
}));

// The SCM registry the `stalled` procedure resolves a project's own pull-request
// URL grammar through (`SCMProvider.pullRequestUrl`). Mocked at the registry
// boundary rather than importing the integrations entrypoint, so these tests stay
// a wiring check: *which* provider is asked, and what happens when none resolves.
// Only the project-scoped lookup `stalled` resolves a pull-request URL grammar
// through is stubbed; the rest of the registry stays real, because the config
// schema's own credential-reference refinement (`src/config/schema.ts`) reads the
// registered manifests and `createMockProjectConfig` parses through it.
vi.mock('@/integrations/scm/registry.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/integrations/scm/registry.js')>()),
	requireProjectSCMProvider: vi.fn(),
}));

vi.mock('@/queue/producer.js', () => ({
	priorityFor: (job: { type: string }) => (job.type === 'pm' ? 10 : undefined),
	removePendingJobById: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/queue/queued-runs.js', () => {
	const PHASE_HINTS = new Set([
		'board',
		'planning',
		'implementation',
		'review',
		'respond-to-review',
		'respond-to-ci',
		'resolve-conflicts',
		'merge-automation',
		'unknown',
	]);
	const deriveQueuedPhaseHint = vi.fn((job) => {
		if (job.type === 'pm') return 'board';
		const { event } = job;
		if (event.kind === 'pull-request-review') {
			return event.reviewState === 'approved' ? 'review' : 'respond-to-review';
		}
		if (event.kind === 'pull-request' && event.action === 'closed' && event.merged === true) {
			return 'resolve-conflicts';
		}
		return 'unknown';
	});
	return {
		toQueuedRuns: vi.fn(),
		deriveQueuedPhaseHint,
		// Mirrors the real helper: a resolved `dispatch.phase` wins, else the
		// event-derived hint (always `board` for a pm job).
		deriveDispatchPhaseHint: vi.fn((dispatch) =>
			typeof dispatch.phase === 'string' && PHASE_HINTS.has(dispatch.phase)
				? dispatch.phase
				: deriveQueuedPhaseHint(dispatch.jobPayload),
		),
	};
});

vi.mock('@/queue/cancellation.js', () => ({
	requestRunCancellation: vi.fn(),
	clearRunCancellation: vi.fn(),
	// The two durable reads `getById` resolves an outstanding termination request
	// from (issue #561).
	isRunCancellationRequested: vi.fn(),
	getRunCancellationOrigin: vi.fn(),
	RUN_CANCELLED_MESSAGE: 'Run cancelled after a cancellation request.',
}));

import { runsRouter } from '@/api/routers/runs.js';
import {
	countWipLimitWaitsByRepository,
	type DispatchRow,
	getActiveDispatchByRunId,
	getDispatchById,
	hasActiveDispatchForCoalesceKeys,
	listActiveDispatchesByDedupKeys,
	listActiveDispatchTaskRefs,
	listDependencyWaits,
	listWaitingDispatches,
	reopenDispatchForManualRetry,
	takeOverStaleDispatchForManualRetry,
} from '@/db/repositories/dispatchesRepository.js';
import {
	findProjectRecordByIdFromDb,
	getProjectByIdFromDb,
	listAllProjectRecordsFromDb,
	listAllProjectsFromDb,
} from '@/db/repositories/projectsRepository.js';
import {
	listActiveReviewSlotsForPullRequest,
	type PullRequestReviewSlot,
	REVIEW_SUPERSEDED_CAP,
	REVIEW_VERDICT_CAP,
} from '@/db/repositories/reviewVerdictsRepository.js';
import {
	clearNextAttemptTrigger,
	listRunAttempts,
	recordNextAttemptTrigger,
} from '@/db/repositories/runAttemptsRepository.js';
import {
	cancelDeferredRunInDb,
	countMergedPullRequestsByRepository,
	countRunsByStatusAndPhase,
	getCompletedReviewRunForOrdinal,
	getLatestCompletedReviewRunForPullRequest,
	getRunByIdFromDb,
	getRunLogsFromDb,
	getRunOutputEvents,
	type ListedRunRow,
	listResolveProblemAttempts,
	listResolveProblemAttemptsForHolders,
	listRunsFromDb,
	listTaskActivitySince,
	markRunUserTerminated,
	recordRunCleanupBlocked,
	type TaskActivityRow,
} from '@/db/repositories/runsRepository.js';
import {
	listSharedCheckReportEpisodeIds,
	readEpisodeRepairs,
} from '@/db/repositories/sharedCheckFailuresRepository.js';
import {
	listStalledDismissals,
	recordStalledDismissal,
} from '@/db/repositories/stalledDismissalsRepository.js';
import { getUserById } from '@/db/repositories/usersRepository.js';
import { listWipSlots, type WipSlotRow } from '@/db/repositories/wipSlotsRepository.js';
import type { runs } from '@/db/schema/runs.js';
import { classifyDispatchClaim } from '@/dispatch/claim-liveness.js';
import {
	cancelDispatchAndWake,
	cancelDispatchForRun,
	createAndPublishDispatch,
	promoteDependencyWaits,
	publishDispatchWakeUp,
	scheduleCoalescedDispatch,
} from '@/dispatch/dispatcher.js';
import {
	ForceReReviewError,
	forceReReview,
	previewForceReReview,
} from '@/dispatch/force-re-review.js';
import { ITEM_ACTIVITY_LOOKBACK_MS, ITEM_STALL_AFTER_MS } from '@/dispatch/item-liveness.js';
import { jobContinuesPreservedCheckout } from '@/dispatch/preserved-worker.js';
import { RunResetError, resetRun } from '@/dispatch/run-reset.js';
import { releasePutBackTicketSlot } from '@/dispatch/wip-limit.js';
import type { ProjectMembership, ProjectRole } from '@/identity/membership.js';
import { getMembership, listAccessibleProjectIds } from '@/identity/membership-service.js';
import type { SwarmUser } from '@/identity/schema.js';
import { DEFAULT_WORKER_SUPPORTED_PHASES } from '@/identity/worker.js';
import { getWorker, getWorkers } from '@/identity/worker-service.js';
import { getPMProvider, requireProjectPMProvider } from '@/integrations/pm/registry.js';
import { requireProjectSCMProvider } from '@/integrations/scm/registry.js';
import {
	type Checkpoint,
	DEFAULT_MAX_CONTINUATIONS,
	DEFAULT_MAX_CONTINUATIONS_WITHOUT_PROGRESS,
} from '@/pipeline/checkpoint.js';
import {
	clearRunCancellation,
	getRunCancellationOrigin,
	isRunCancellationRequested,
	RUN_CANCELLED_MESSAGE,
	requestRunCancellation,
} from '@/queue/cancellation.js';
import type { SwarmJob } from '@/queue/jobs.js';
import { type QueuedRun, toQueuedRuns } from '@/queue/queued-runs.js';
import {
	buildConflictCheckJob,
	conflictCheckCoalesceKey,
} from '@/triggers/handlers/resolve-conflicts.js';
import { reconcileTerminatedWorktree } from '@/worktree/termination-cleanup.js';
import {
	createMockPmEvent,
	createMockPmWebhookJob,
	createMockProjectConfig,
	createMockProjectRecord,
	createMockWorkItem,
} from '../../../helpers/factories.js';

type RunRow = typeof runs.$inferSelect;

// Small local builder — no `createMockRun` factory exists and only these run
// tests need one, so it stays inline rather than expanding tests/helpers.
/** A `listRunsFromDb` row: the stored run plus its list-only facts (issue #1339). */
function toListed(run: RunRow): ListedRunRow {
	return { ...run, retryCount: 0, errorSummary: null };
}

function makeListedRun(overrides: Partial<RunRow> = {}): ListedRunRow {
	return toListed(makeRun(overrides));
}

function makeRun(overrides: Partial<RunRow> = {}): RunRow {
	return {
		id: 'run-1',
		projectId: 'p1',
		maintenanceTarget: null,
		maintenanceRequestId: null,
		maintenanceMachine: null,
		maintenanceOutcome: null,
		maintenanceReportedAt: null,
		maintenancePreviousCommit: null,
		kind: 'pipeline',
		repository: 'SmartTechBrewery/swarm',
		taskId: '103',
		workItemId: null,
		workItemTitle: null,
		workItemUrl: null,
		prNumber: null,
		prTitle: null,
		producedPrUrl: null,
		phase: 'implementation',
		workerId: null,
		workerUserId: null,
		workerFencingToken: null,
		engine: null,
		model: null,
		reasoning: null,
		status: 'completed',
		reviewVerdict: null,
		reviewOrdinal: null,
		reviewAutomationOutcome: null,
		reviewAbsorbed: null,
		resolveProblemOutcome: null,
		ciDiagnosis: null,
		reviewMergeOutcome: null,
		reviewMergeMessage: null,
		reviewMergeAttempt: null,
		reviewMergeApprovedHeadSha: null,
		reviewMergeChecksRerunHeadSha: null,
		reviewMergeChecksRerunAt: null,
		reviewSupersededAt: null,
		exitCode: 0,
		timedOut: false,
		error: null,
		startedAt: new Date('2026-07-10T00:00:00Z'),
		completedAt: new Date('2026-07-10T00:01:00Z'),
		nextRetryAt: null,
		durationMs: 60000,
		timeoutMs: null,
		usage: null,
		delegations: null,
		jobPayload: null,
		planningScope: null,
		failureDiagnosis: null,
		agentSessionId: null,
		recovery: null,
		cancellation: null,
		resetStartedAt: null,
		nextAttemptTrigger: null,
		nextAttemptRequestedAt: null,
		resolvesRunId: null,
		checkpoint: null,
		continuationCount: 0,
		continuationProgressCount: 0,
		continuationNoProgressStreak: 0,
		outputBytes: 0,
		outputTruncated: false,
		...overrides,
	};
}

/** A valid Tier 2 hand-off (issue #503) for the `checkpointed` rows below. */
const CHECKPOINT: Checkpoint = {
	phase: 'implementation',
	completed: ['Added the schema field and its tests.'],
	remaining: ['Update the configuration table.', 'Run lint and the focused tests.'],
	decisions: ['Storage migration is out of scope.'],
	workingTree: { modified: ['src/config/schema.ts'], added: [], deleted: [] },
};

const SCM_PAYLOAD: SwarmJob = {
	type: 'scm',
	providerId: 'github',
	projectId: 'p1',
	event: {
		kind: 'pull-request',
		repoFullName: 'SmartTechBrewery/swarm',
		isCommentEvent: false,
	},
};

function makeDispatch(overrides: Partial<DispatchRow> = {}): DispatchRow {
	return {
		id: 'dispatch-1',
		projectId: 'p1',
		taskId: '103',
		phase: 'implementation',
		repository: null,
		prNumber: null,
		state: 'retry-scheduled',
		waitReason: 'rate-limit',
		outcome: null,
		dedupKey: null,
		coalesceKey: null,
		continuation: false,
		priority: 0,
		attempt: 1,
		wakeSeq: 1,
		availableAt: new Date('2026-07-10T00:30:00Z'),
		jobPayload: SCM_PAYLOAD,
		runId: 'run-1',
		selectedWorkerId: null,
		workerSessionId: null,
		workerFencingToken: null,
		leaseOwner: null,
		leaseExpiresAt: null,
		lastError: null,
		source: 'webhook',
		createdAt: new Date('2026-07-10T00:00:00Z'),
		updatedAt: new Date('2026-07-10T00:00:00Z'),
		completedAt: null,
		...overrides,
	};
}

const ADMIN_USER: SwarmUser = {
	id: '00000000-0000-4000-8000-000000000000',
	identifier: 'tester@example.com',
	displayName: 'Tester',
	instanceAdmin: true,
	createdAt: new Date(0),
	updatedAt: new Date(0),
};

const ORDINARY_USER: SwarmUser = {
	id: '00000000-0000-4000-8000-0000000000ff',
	identifier: 'member@example.com',
	displayName: 'Member',
	instanceAdmin: false,
	createdAt: new Date(0),
	updatedAt: new Date(0),
};

function membershipFor(role: ProjectRole, projectId = 'p1'): ProjectMembership {
	return {
		id: '99999999-9999-4999-8999-999999999999',
		projectId,
		userId: ORDINARY_USER.id,
		role,
		createdAt: new Date(0),
	};
}

const ATTEMPT_1 = '11111111-aaaa-4aaa-8aaa-000000000001';
const ATTEMPT_2 = '11111111-aaaa-4aaa-8aaa-000000000002';
/** When the Retry now marker under test was recorded (issue #1400). */
const RETRY_REQUESTED_AT = new Date('2026-11-10T10:00:00.000Z');

describe('runsRouter', () => {
	// The base suite runs as an instanceAdmin (authorization bypassed); the
	// project-scoped authorization suite below exercises the ordinary-user paths.
	const AUTHED_USER = ADMIN_USER;
	const caller = runsRouter.createCaller({ user: AUTHED_USER });

	beforeEach(() => {
		vi.mocked(getMembership).mockReset();
		vi.mocked(listAccessibleProjectIds).mockReset();
		vi.mocked(listRunsFromDb).mockReset();
		vi.mocked(getRunByIdFromDb).mockReset();
		vi.mocked(getRunLogsFromDb).mockReset();
		vi.mocked(getRunOutputEvents).mockReset();
		vi.mocked(listRunAttempts).mockReset();
		vi.mocked(recordNextAttemptTrigger).mockReset();
		vi.mocked(recordNextAttemptTrigger).mockResolvedValue(RETRY_REQUESTED_AT);
		vi.mocked(clearNextAttemptTrigger).mockReset();
		vi.mocked(clearNextAttemptTrigger).mockResolvedValue(undefined);
		vi.mocked(cancelDeferredRunInDb).mockReset();
		vi.mocked(recordRunCleanupBlocked).mockReset();
		vi.mocked(reconcileTerminatedWorktree).mockReset();
		vi.mocked(reconcileTerminatedWorktree).mockResolvedValue({ outcome: 'absent' });
		vi.mocked(requestRunCancellation).mockReset();
		vi.mocked(clearRunCancellation).mockReset();
		vi.mocked(isRunCancellationRequested).mockReset();
		vi.mocked(isRunCancellationRequested).mockResolvedValue(false);
		vi.mocked(getRunCancellationOrigin).mockReset();
		vi.mocked(getRunCancellationOrigin).mockResolvedValue(null);
		vi.mocked(toQueuedRuns).mockReset();
		vi.mocked(getProjectByIdFromDb).mockReset();
		vi.mocked(listAllProjectsFromDb).mockReset();
		vi.mocked(listAllProjectsFromDb).mockResolvedValue([]);
		vi.mocked(findProjectRecordByIdFromDb).mockReset();
		vi.mocked(listAllProjectRecordsFromDb).mockReset();
		vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([]);
		vi.mocked(getPMProvider).mockReset();
		vi.mocked(getActiveDispatchByRunId).mockReset();
		vi.mocked(hasActiveDispatchForCoalesceKeys).mockReset();
		vi.mocked(hasActiveDispatchForCoalesceKeys).mockResolvedValue(false);
		vi.mocked(getDispatchById).mockReset();
		vi.mocked(listWaitingDispatches).mockReset();
		vi.mocked(listWaitingDispatches).mockResolvedValue([]);
		vi.mocked(listTaskActivitySince).mockReset();
		vi.mocked(listTaskActivitySince).mockResolvedValue([]);
		vi.mocked(listActiveDispatchTaskRefs).mockReset();
		vi.mocked(listActiveDispatchTaskRefs).mockResolvedValue([]);
		vi.mocked(listWipSlots).mockReset();
		vi.mocked(listWipSlots).mockResolvedValue([]);
		vi.mocked(listSharedCheckReportEpisodeIds).mockReset();
		vi.mocked(listSharedCheckReportEpisodeIds).mockResolvedValue(new Map());
		vi.mocked(readEpisodeRepairs).mockReset();
		vi.mocked(readEpisodeRepairs).mockResolvedValue(new Map());
		vi.mocked(listResolveProblemAttemptsForHolders).mockReset();
		vi.mocked(listResolveProblemAttemptsForHolders).mockResolvedValue([]);
		vi.mocked(listActiveDispatchesByDedupKeys).mockReset();
		vi.mocked(listActiveDispatchesByDedupKeys).mockResolvedValue([]);
		vi.mocked(countWipLimitWaitsByRepository).mockReset();
		vi.mocked(countWipLimitWaitsByRepository).mockResolvedValue([]);
		vi.mocked(listStalledDismissals).mockReset();
		vi.mocked(listStalledDismissals).mockResolvedValue([]);
		vi.mocked(recordStalledDismissal).mockReset();
		vi.mocked(recordStalledDismissal).mockResolvedValue({ dismissedAt: new Date(0) });
		vi.mocked(reopenDispatchForManualRetry).mockReset();
		vi.mocked(takeOverStaleDispatchForManualRetry).mockReset();
		// The overwhelmingly common shape: the run's dispatch is queued, not claimed.
		vi.mocked(classifyDispatchClaim).mockReset().mockReturnValue('waiting');
		vi.mocked(cancelDispatchAndWake).mockReset();
		vi.mocked(cancelDispatchForRun).mockReset();
		vi.mocked(createAndPublishDispatch).mockReset();
		vi.mocked(publishDispatchWakeUp).mockReset();
		vi.mocked(resetRun).mockReset();
		vi.mocked(forceReReview).mockReset();
		vi.mocked(previewForceReReview).mockReset();
		vi.mocked(scheduleCoalescedDispatch).mockReset();
		vi.mocked(getWorker).mockReset();
		vi.mocked(getWorkers).mockReset();
		vi.mocked(getWorkers).mockResolvedValue([]);
		vi.mocked(getUserById).mockReset();
		// An empty ledger is the default: every run that is not a completed, ledgered
		// Review skips this read entirely, and the ones below state their own slots.
		vi.mocked(listActiveReviewSlotsForPullRequest).mockReset();
		vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([]);
		vi.mocked(getCompletedReviewRunForOrdinal).mockReset();
		vi.mocked(getCompletedReviewRunForOrdinal).mockResolvedValue(undefined);
	});

	describe('list', () => {
		it('returns whatever listRunsFromDb resolves and applies default pagination', async () => {
			const nextRetryAt = new Date('2026-07-10T00:30:00Z');
			const data = [
				makeListedRun({
					id: 'run-1',
					nextRetryAt,
					workItemTitle: 'Fix the widget',
					workItemUrl: 'https://github.com/acme/widgets/issues/103',
				}),
				makeListedRun({ id: 'run-2' }),
			];
			vi.mocked(listRunsFromDb).mockResolvedValue({ data, total: 2 });

			const result = await caller.list({});
			// Every row is widened with the additive `workerName` (issue #523);
			// neither of these ran on a worker, so both resolve to null.
			expect(result).toEqual({
				data: data.map((run) => ({ ...run, workerName: null })),
				total: 2,
			});
			expect(result.data[0].nextRetryAt).toEqual(nextRetryAt);
			expect(listRunsFromDb).toHaveBeenCalledWith({ limit: 50, offset: 0 });
		});

		// issue #523 — the Runs table names the machine under the phase, so the
		// list resolves the recorded worker id into a display name server-side.
		it('names the worker machine that executed each run, in one batched lookup', async () => {
			const data = [
				makeListedRun({ id: 'run-1', workerId: 'worker-a' }),
				makeListedRun({ id: 'run-2', workerId: 'worker-a' }),
				makeListedRun({ id: 'run-3', workerId: null }),
			];
			vi.mocked(listRunsFromDb).mockResolvedValue({ data, total: 3 });
			vi.mocked(getWorkers).mockResolvedValue([
				{
					id: 'worker-a',
					ownerUserId: 'user-1',
					displayName: 'studio-mac',
					capabilities: ['claude'],
					// No declaration (issue #783), so the probe is the effective set.
					probedCapabilities: ['claude'],
					declaredCapabilities: null,
					supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
					repositories: [],
					hostname: null,
					drainingSince: null,
					update: null,
					version: null,
					worktreeSweep: null,
					build: null,
					supervision: 'unknown',
					createdAt: new Date(0),
					updatedAt: new Date(0),
				},
			]);

			const result = await caller.list({});

			expect(result.data.map((run) => run.workerName)).toEqual(['studio-mac', 'studio-mac', null]);
			// The two rows sharing a worker cost one read, not one per row.
			expect(getWorkers).toHaveBeenCalledExactlyOnceWith(['worker-a']);
		});

		it('skips the lookup entirely when no listed run recorded a worker', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({
				data: [makeListedRun({ id: 'run-1' })],
				total: 1,
			});

			const result = await caller.list({});

			expect(result.data[0].workerName).toBeNull();
			expect(getWorkers).not.toHaveBeenCalled();
		});

		it('reports a run whose recorded worker no longer resolves without a machine name', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({
				data: [makeListedRun({ id: 'run-1', workerId: 'worker-gone' })],
				total: 1,
			});
			vi.mocked(getWorkers).mockResolvedValue([]);

			const result = await caller.list({});

			expect(result.data[0].workerName).toBeNull();
			expect(result.data[0].workerId).toBe('worker-gone');
		});

		// Issue #1182 — the list's time window, which `swarm run list --since` sends.
		it('passes a since window to the repository as a startedSince instant', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });
			const since = '2026-07-09T00:00:00.000Z';

			await caller.list({ status: 'failed', since });

			expect(listRunsFromDb).toHaveBeenCalledWith({
				status: 'failed',
				limit: 50,
				offset: 0,
				startedSince: new Date(since),
			});
		});

		// Issue #1339 — the operator MCP server's `runs_list` filters and ordering.
		it("converts issue #1339's filters into the repository filter", async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

			await caller.list({
				status: ['failed', 'checkpointed'],
				repository: 'acme/widgets',
				taskId: '103',
				prNumber: 77,
				workerId: '11111111-1111-4111-8111-111111111111',
				cli: 'claude',
				startedSince: '2026-07-01T00:00:00Z',
				startedBefore: '2026-07-02T00:00:00Z',
				completedSince: '2026-07-03T00:00:00Z',
				completedBefore: '2026-07-04T00:00:00Z',
				sort: 'completedAt',
				order: 'asc',
			});

			expect(listRunsFromDb).toHaveBeenCalledWith({
				status: ['failed', 'checkpointed'],
				repository: 'acme/widgets',
				taskId: '103',
				prNumber: '77',
				workerId: '11111111-1111-4111-8111-111111111111',
				cli: 'claude',
				startedSince: new Date('2026-07-01T00:00:00Z'),
				startedBefore: new Date('2026-07-02T00:00:00Z'),
				completedSince: new Date('2026-07-03T00:00:00Z'),
				completedBefore: new Date('2026-07-04T00:00:00Z'),
				sort: 'completedAt',
				order: 'asc',
				limit: 50,
				offset: 0,
			});
		});

		it('keeps the later of since and startedSince when both are sent', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

			await caller.list({ since: '2026-07-05T00:00:00Z', startedSince: '2026-07-01T00:00:00Z' });

			expect(listRunsFromDb).toHaveBeenCalledWith({
				limit: 50,
				offset: 0,
				startedSince: new Date('2026-07-05T00:00:00Z'),
			});
		});

		it.each([
			['an empty status array', { status: [] }],
			['a worker id that is not a uuid', { workerId: 'studio-mac' }],
			['an unknown CLI', { cli: 'gemini' }],
			['a non-positive pull request number', { prNumber: 0 }],
			['an unknown sort column', { sort: 'durationMs' }],
			['a completedBefore that is not ISO 8601', { completedBefore: 'tomorrow' }],
		])('refuses %s at the boundary, without querying', async (_label, input) => {
			await expect(caller.list(input as never)).rejects.toThrowError(
				expect.objectContaining({ code: 'BAD_REQUEST' }),
			);
			expect(listRunsFromDb).not.toHaveBeenCalled();
		});

		it('refuses a since that is not an ISO 8601 timestamp, without querying', async () => {
			await expect(caller.list({ since: 'yesterday' })).rejects.toThrowError(
				expect.objectContaining({ code: 'BAD_REQUEST' }),
			);
			expect(listRunsFromDb).not.toHaveBeenCalled();
		});

		// Issue #971 — same fallback in the list, for the same reason: a maintenance row
		// whose machine has been retired still names it, while an ordinary pipeline row
		// with a gone worker keeps showing no machine rather than an invented one.
		it('names a retired machine from the maintenance run itself', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({
				data: [
					makeListedRun({
						id: 'run-update',
						kind: 'worker-update',
						phase: 'worker-update',
						repository: null,
						taskId: null,
						workerId: null,
						maintenanceMachine: 'studio-mac',
						maintenanceTarget: 'main',
					}),
					makeListedRun({ id: 'run-pipeline', workerId: 'worker-gone' }),
				],
				total: 2,
			});
			vi.mocked(getWorkers).mockResolvedValue([]);

			const result = await caller.list({});

			expect(result.data.map((run) => run.workerName)).toEqual(['studio-mac', null]);
		});

		it('degrades to unnamed machines when the lookup itself fails', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({
				data: [makeListedRun({ id: 'run-1', workerId: 'worker-a' })],
				total: 1,
			});
			vi.mocked(getWorkers).mockRejectedValue(new Error('workers table unavailable'));

			const result = await caller.list({});

			expect(result.data[0].workerName).toBeNull();
		});

		it('exposes a completed Review run’s verdict in the list data shape (issue #218)', async () => {
			const data = [
				makeListedRun({
					id: 'run-1',
					phase: 'review',
					status: 'completed',
					reviewVerdict: 'approve',
				}),
			];
			vi.mocked(listRunsFromDb).mockResolvedValue({ data, total: 1 });

			const result = await caller.list({ phase: 'review' });
			expect(result.data[0].reviewVerdict).toBe('approve');
		});

		it('passes filters and pagination through unchanged', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

			await caller.list({
				projectId: 'p1',
				status: 'failed',
				phase: 'review',
				limit: 10,
				offset: 20,
			});

			expect(listRunsFromDb).toHaveBeenCalledWith({
				projectId: 'p1',
				status: 'failed',
				phase: 'review',
				limit: 10,
				offset: 20,
			});
		});

		it('returns an empty result set', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

			const result = await caller.list({});
			expect(result).toEqual({ data: [], total: 0 });
		});

		it('rejects an invalid status enum value at the boundary', async () => {
			await expect(caller.list({ status: 'exploded' as never })).rejects.toThrow();
			expect(listRunsFromDb).not.toHaveBeenCalled();
		});

		it('rejects an invalid phase enum value at the boundary', async () => {
			await expect(caller.list({ phase: 'deploy' as never })).rejects.toThrow();
			expect(listRunsFromDb).not.toHaveBeenCalled();
		});

		// Issue #1378: the runs-list badge decides "Manual action required" from the
		// same two ledger facts `getById` hands the detail page, so the list resolves
		// them for the rows that can be the cap-spent approval stop — and only those.
		describe('review-cap facts', () => {
			function slot(overrides: Partial<PullRequestReviewSlot> = {}): PullRequestReviewSlot {
				return {
					ordinal: 1,
					state: 'submitted',
					headSha: 'head-1',
					capOverrideGrantedAt: null,
					capOverrideConsumedAt: null,
					dispatchActive: false,
					superseded: false,
					...overrides,
				};
			}

			/** A pull request stopped by superseded approvals alone. */
			function supersededSlots(): PullRequestReviewSlot[] {
				return Array.from({ length: REVIEW_SUPERSEDED_CAP }, (_, i) =>
					slot({ ordinal: 1, headSha: `head-${i}`, superseded: true }),
				);
			}

			const CAP_SPENT_ROW = {
				status: 'completed',
				phase: 'review',
				prNumber: '262',
				reviewVerdict: 'approve',
				reviewMergeOutcome: 'not-eligible',
				reviewSupersededAt: new Date('2026-07-10T00:00:30Z'),
				reviewOrdinal: 1,
			} as const;

			it('resolves the cap-spent approval stop and the bound that made it', async () => {
				vi.mocked(listRunsFromDb).mockResolvedValue({
					data: [makeListedRun({ id: 'run-1', ...CAP_SPENT_ROW })],
					total: 1,
				});
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(supersededSlots());

				const result = await caller.list({});

				expect(result.data[0]).toMatchObject({
					reviewCapSpent: true,
					reviewCapStop: 'superseded-bound',
				});
				expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledExactlyOnceWith(
					'p1',
					'SmartTechBrewery/swarm',
					'262',
				);
			});

			it('reads the ledger once per pull request on the page', async () => {
				vi.mocked(listRunsFromDb).mockResolvedValue({
					data: [
						makeListedRun({ id: 'run-1', ...CAP_SPENT_ROW }),
						makeListedRun({ id: 'run-2', ...CAP_SPENT_ROW }),
					],
					total: 2,
				});
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(supersededSlots());

				const result = await caller.list({});

				expect(result.data.map((run) => run.reviewCapSpent)).toEqual([true, true]);
				expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledTimes(1);
			});

			it('makes no ledger read, and adds no field, for any other row', async () => {
				vi.mocked(listRunsFromDb).mockResolvedValue({
					data: [
						makeListedRun({
							id: 'changes',
							...CAP_SPENT_ROW,
							reviewVerdict: 'request-changes',
							reviewMergeOutcome: null,
							reviewAutomationOutcome: 'manual-intervention-required',
						}),
						makeListedRun({ id: 'running', ...CAP_SPENT_ROW, status: 'running' }),
						makeListedRun({ id: 'merged', ...CAP_SPENT_ROW, reviewMergeOutcome: 'merged' }),
						makeListedRun({ id: 'impl', phase: 'implementation' }),
					],
					total: 4,
				});

				const result = await caller.list({});

				for (const run of result.data) {
					expect(run).not.toHaveProperty('reviewCapSpent');
					expect(run).not.toHaveProperty('reviewCapStop');
				}
				expect(listActiveReviewSlotsForPullRequest).not.toHaveBeenCalled();
			});

			it('reports no facts, rather than failing the list, when the ledger read fails', async () => {
				vi.mocked(listRunsFromDb).mockResolvedValue({
					data: [makeListedRun({ id: 'run-1', ...CAP_SPENT_ROW })],
					total: 1,
				});
				vi.mocked(listActiveReviewSlotsForPullRequest).mockRejectedValue(new Error('db down'));

				const result = await caller.list({});

				expect(result.data[0]).toMatchObject({ reviewCapSpent: null, reviewCapStop: null });
			});

			it('reports the allowance as no longer spent once Force re-review has granted a slot', async () => {
				const slots = supersededSlots();
				slots[REVIEW_SUPERSEDED_CAP - 1] = {
					...slots[REVIEW_SUPERSEDED_CAP - 1],
					capOverrideGrantedAt: new Date(),
				};
				vi.mocked(listRunsFromDb).mockResolvedValue({
					data: [makeListedRun({ id: 'run-1', ...CAP_SPENT_ROW })],
					total: 1,
				});
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

				const result = await caller.list({});

				expect(result.data[0].reviewCapSpent).toBe(false);
			});
		});
	});

	// issue #840 — the item-centric liveness read model. The pure classifier
	// (`@/dispatch/item-liveness.js`) is deliberately *not* mocked here: these
	// exercise the wiring (which reads, which window, which policy) through the
	// real decision, so the procedure and the read model cannot drift apart.
	describe('stalled', () => {
		const SILENT_AT = new Date('2026-08-31T00:00:00.000Z');

		function activityRow(overrides: Partial<TaskActivityRow> = {}): TaskActivityRow {
			return {
				projectId: 'p1',
				repository: 'acme/widgets',
				taskId: '92',
				runId: 'run-review',
				phase: 'review',
				status: 'completed',
				prNumber: '92',
				prTitle: 'Fix the widget',
				workItemId: null,
				workItemTitle: null,
				workItemUrl: null,
				producedPrUrl: null,
				reviewVerdict: 'request-changes',
				reviewAutomationOutcome: null,
				reviewMergeOutcome: null,
				failureDiagnosisKind: null,
				lastActivityAt: SILENT_AT,
				liveRunCount: 0,
				mergedRunCount: 0,
				...overrides,
			};
		}

		beforeEach(() => {
			vi.setSystemTime(new Date(SILENT_AT.getTime() + 2 * ITEM_STALL_AFTER_MS));
			// The registry's own behaviour for a project naming no registered,
			// runtime-ready provider: it throws (`src/integrations/scm/registry.ts`).
			// The default here, so a test that says nothing about the provider
			// exercises the unlinked path rather than a convenient fake.
			vi.mocked(requireProjectSCMProvider).mockReset();
			vi.mocked(requireProjectSCMProvider).mockImplementation(() => {
				throw new Error('no runtime-ready SCM provider');
			});
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		/** A provider stub carrying nothing but the pure URL grammar under test. */
		function scmProviderSpelling(pullRequestUrl: (repo: string, pr: number | string) => string) {
			return { pullRequestUrl } as unknown as ReturnType<typeof requireProjectSCMProvider>;
		}

		it('reports a silent unit with no recorded hand-off', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([activityRow()]);

			await expect(caller.stalled({})).resolves.toEqual([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					unit: 'pull-request',
					reference: '92',
					taskId: '92',
					phase: 'review',
					runId: 'run-review',
					runStatus: 'completed',
					prNumber: '92',
					prTitle: 'Fix the widget',
					lastActivityAt: SILENT_AT.toISOString(),
					stalledForMs: 2 * ITEM_STALL_AFTER_MS,
				},
			]);
		});

		// The link has to be the *project's own* provider's, spelled against the
		// row's own repository (issue #683) — deriving `github.com/<repo>/pull/<n>`
		// client-side is what sent a GitLab project's operators to a GitHub URL.
		it.each([
			[
				'gitlab',
				(repo: string, pr: number | string) => `https://gitlab.com/${repo}/-/merge_requests/${pr}`,
				'https://gitlab.com/acme/widgets/-/merge_requests/92',
			],
			[
				'bitbucket',
				(repo: string, pr: number | string) => `https://bitbucket.org/${repo}/pull-requests/${pr}`,
				'https://bitbucket.org/acme/widgets/pull-requests/92',
			],
		])('resolves a stalled pull request’s URL through the %s provider', async (_id, spelling, expected) => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([activityRow()]);
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({ id: 'p1' }),
			]);
			vi.mocked(requireProjectSCMProvider).mockReturnValue(scmProviderSpelling(spelling));

			const [item] = await caller.stalled({});

			expect(requireProjectSCMProvider).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
			expect(item.prUrl).toBe(expected);
		});

		// A board card links to its own card URL; asking a provider to spell a pull
		// request it has no number for would only invent one.
		it('leaves a work-item row unlinked to any pull request', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				activityRow({
					taskId: '103',
					phase: 'implementation',
					prNumber: null,
					prTitle: null,
					reviewVerdict: null,
					workItemId: 'PVTI_abc',
				}),
			]);
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({ id: 'p1' }),
			]);
			vi.mocked(requireProjectSCMProvider).mockReturnValue(
				scmProviderSpelling((repo, pr) => `https://example.test/${repo}/${pr}`),
			);

			const [item] = await caller.stalled({});

			expect(item.unit).toBe('work-item');
			expect(item.prUrl).toBeUndefined();
			expect(requireProjectSCMProvider).not.toHaveBeenCalled();
		});

		// The whole point of the view is reporting work nobody is looking at, so one
		// project whose provider does not resolve must cost that project's links —
		// never the report.
		it('still reports a row whose project resolves no provider', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([activityRow()]);
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({ id: 'p1' }),
			]);

			const [item] = await caller.stalled({});

			expect(item.reference).toBe('92');
			expect(item.prUrl).toBeUndefined();
		});

		it('reads all three tables over the lookback window, unscoped, for an instanceAdmin', async () => {
			await caller.stalled({});

			expect(listTaskActivitySince).toHaveBeenCalledExactlyOnceWith({
				since: new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS),
			});
			expect(listActiveDispatchTaskRefs).toHaveBeenCalledExactlyOnceWith();
			expect(listStalledDismissals).toHaveBeenCalledExactlyOnceWith({
				since: new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS),
			});
		});

		// Issue #1066: merge automation is per repository, so two repositories of one
		// project are judged by their own setting — an approval with no merge outcome is
		// stalled only where merge automation was on.
		it('classifies each repository’s approval by that repository’s own merge automation', async () => {
			const approved = { reviewVerdict: 'approve' } as const;
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				activityRow({ ...approved, repository: 'acme/widgets' }),
				activityRow({ ...approved, repository: 'acme/gadgets', runId: 'run-gadgets' }),
			]);
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({
					id: 'p1',
					repositories: [{ repo: 'acme/widgets', autoMerge: true }, { repo: 'acme/gadgets' }],
				}),
			);

			const items = await caller.stalled({ projectId: 'p1' });

			expect(items.map((item) => item.repository)).toEqual(['acme/widgets']);
		});

		it('scopes all three reads to the requested project', async () => {
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({ id: 'p1' }),
			);

			await caller.stalled({ projectId: 'p1' });

			expect(listTaskActivitySince).toHaveBeenCalledExactlyOnceWith({
				since: new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS),
				projectIds: ['p1'],
			});
			expect(listActiveDispatchTaskRefs).toHaveBeenCalledExactlyOnceWith(['p1']);
			expect(listStalledDismissals).toHaveBeenCalledExactlyOnceWith({
				since: new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS),
				projectIds: ['p1'],
			});
		});

		// issue #880 — one dismissal removes exactly its own row.
		it('omits a dismissed unit and leaves its neighbours reported', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				activityRow(),
				activityRow({ taskId: '95', prNumber: '95', runId: 'run-other' }),
			]);
			vi.mocked(listStalledDismissals).mockResolvedValue([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					unit: 'pull-request',
					reference: '92',
					lastActivityAt: SILENT_AT,
				},
			]);

			const items = await caller.stalled({});

			expect(items.map((item) => item.reference)).toEqual(['95']);
		});

		// `stalled_dismissals.unit` is `text`, so a row naming a kind this build does
		// not know must be dropped rather than suppressing on an unreadable key.
		it('ignores a dismissal whose stored unit kind is not a known one', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([activityRow()]);
			vi.mocked(listStalledDismissals).mockResolvedValue([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					unit: 'epic',
					reference: '92',
					lastActivityAt: SILENT_AT,
				},
			]);

			const items = await caller.stalled({});

			expect(items.map((item) => item.reference)).toEqual(['92']);
		});

		it('does not report a unit an active dispatch still owes work to', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([activityRow()]);
			vi.mocked(listActiveDispatchTaskRefs).mockResolvedValue([
				{ projectId: 'p1', taskId: '92-ci', phase: 'respond-to-ci' },
			]);

			await expect(caller.stalled({})).resolves.toEqual([]);
		});

		// The policy map is read exactly as the pipeline reads it: `autoAdvance`
		// is off unless set, so an unset project rests a completed plan.
		it('passes each project’s own pipeline policy through', async () => {
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				activityRow({ projectId: 'p1', taskId: '103', phase: 'planning', prNumber: null }),
				activityRow({ projectId: 'p2', taskId: '104', phase: 'planning', prNumber: null }),
			]);
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({ id: 'p1' }),
				createMockProjectRecord({
					id: 'p2',
					pipeline: { planning: { autoAdvance: true } },
				}),
			]);

			const items = await caller.stalled({});

			// p1 does not auto-advance, so its plan is awaiting a human; p2 does,
			// so nothing explains its silence.
			expect(items.map((item) => item.projectId)).toEqual(['p2']);
		});
	});

	// issue #1192 — each repository's WIP limit in use. The pure read model
	// (`@/queue/wip-usage.js`) is not mocked, so these exercise the wiring — which
	// reads, which scope, which limit — through the real classification.
	describe('wip', () => {
		const OPENED_AT = new Date('2026-10-29T08:00:00.000Z');

		function slotRow(overrides: Partial<WipSlotRow> = {}): WipSlotRow {
			return {
				projectId: 'p1',
				repository: 'acme/widgets',
				taskId: '103',
				workItemId: 'item-103',
				workItemTitle: 'Add widgets',
				workItemUrl: 'https://github.com/acme/widgets/issues/103',
				openedPhase: 'planning',
				openedAt: OPENED_AT,
				prNumber: null,
				...overrides,
			};
		}

		beforeEach(() => {
			vi.setSystemTime(new Date(OPENED_AT.getTime() + 2 * ITEM_STALL_AFTER_MS));
			vi.mocked(requireProjectSCMProvider).mockReset();
			vi.mocked(requireProjectSCMProvider).mockImplementation(() => {
				throw new Error('no runtime-ready SCM provider');
			});
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('is empty, reading no activity, when no repository holds a slot or a waiter', async () => {
			await expect(caller.wip({})).resolves.toEqual([]);
			expect(listWipSlots).toHaveBeenCalledExactlyOnceWith(undefined);
			expect(countWipLimitWaitsByRepository).toHaveBeenCalledExactlyOnceWith(undefined);
			expect(listTaskActivitySince).not.toHaveBeenCalled();
		});

		// Issue #1428: a waiting holder carries the Resolve problem attempt on its
		// current situation, read best-effort.
		it('folds the Resolve problem attempt onto a waiting holder', async () => {
			vi.mocked(listWipSlots).mockResolvedValue([slotRow()]);
			vi.mocked(listResolveProblemAttemptsForHolders).mockResolvedValue([
				{
					id: 'attempt-1',
					projectId: 'p1',
					repository: 'acme/widgets',
					taskId: '103',
					resolvesRunId: null,
					status: 'failed',
					error: 'could not resolve the stuck ticket',
					resolveProblemOutcome: null,
					startedAt: new Date(OPENED_AT.getTime() + 60_000),
					completedAt: new Date(OPENED_AT.getTime() + 120_000),
				},
			]);

			const [entry] = await caller.wip({});

			expect(listResolveProblemAttemptsForHolders).toHaveBeenCalledWith(
				expect.objectContaining({
					anchorRunIds: [],
					tickets: [
						{ projectId: 'p1', repository: 'acme/widgets', taskId: '103', since: OPENED_AT },
					],
				}),
			);
			expect(entry?.tickets[0]).toMatchObject({
				state: 'waiting-on-operator',
				operatorReason: 'stalled',
				resolveProblem: {
					runId: 'attempt-1',
					state: 'unresolved',
					message: 'could not resolve the stuck ticket',
				},
			});
		});

		it('reports waiting holders without an attempt, rather than failing, when that read fails', async () => {
			vi.mocked(listWipSlots).mockResolvedValue([slotRow()]);
			vi.mocked(listActiveDispatchesByDedupKeys).mockRejectedValue(new Error('db down'));

			const [entry] = await caller.wip({});

			expect(entry?.tickets[0]?.state).toBe('waiting-on-operator');
			expect(entry?.tickets[0]?.resolveProblem).toBeUndefined();
		});

		it('reports in flight against the repository’s own limit, the waiters, and each holder', async () => {
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({
					id: 'p1',
					repositories: [{ repo: 'acme/widgets', wipLimit: 3 }],
				}),
			]);
			vi.mocked(listWipSlots).mockResolvedValue([slotRow()]);
			vi.mocked(countWipLimitWaitsByRepository).mockResolvedValue([
				{ projectId: 'p1', repository: 'acme/widgets', count: 2 },
			]);
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					taskId: '103',
					runId: 'run-plan',
					phase: 'planning',
					status: 'completed',
					prNumber: null,
					prTitle: null,
					workItemId: null,
					workItemTitle: null,
					workItemUrl: null,
					producedPrUrl: null,
					reviewVerdict: null,
					reviewAutomationOutcome: null,
					reviewMergeOutcome: null,
					failureDiagnosisKind: null,
					lastActivityAt: OPENED_AT,
					liveRunCount: 0,
					mergedRunCount: 0,
				},
			]);

			await expect(caller.wip({})).resolves.toEqual([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					limit: 3,
					inFlight: 1,
					waiting: 2,
					tickets: [
						{
							taskId: '103',
							workItemId: 'item-103',
							workItemTitle: 'Add widgets',
							workItemUrl: 'https://github.com/acme/widgets/issues/103',
							openedPhase: 'planning',
							openedAt: OPENED_AT.toISOString(),
							state: 'waiting-on-operator',
							operatorReason: 'plan-awaiting-greenlight',
							phase: 'planning',
							latestRunId: 'run-plan',
							lastActivityAt: OPENED_AT.toISOString(),
						},
					],
				},
			]);
			expect(listTaskActivitySince).toHaveBeenCalledWith({
				since: new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS),
				projectIds: undefined,
			});
		});

		// Issue #1493: a holder whose latest run is a shared check failure's report
		// carries that episode's base-branch repair.
		it('folds the shared check repair onto a holder waiting on the report', async () => {
			vi.mocked(listWipSlots).mockResolvedValue([slotRow({ prNumber: '10' })]);
			vi.mocked(listTaskActivitySince).mockResolvedValue([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					taskId: '10-ci',
					runId: 'run-report',
					phase: 'respond-to-ci',
					status: 'failed',
					prNumber: '10',
					prTitle: null,
					workItemId: null,
					workItemTitle: null,
					workItemUrl: null,
					producedPrUrl: null,
					reviewVerdict: null,
					reviewAutomationOutcome: null,
					reviewMergeOutcome: null,
					failureDiagnosisKind: 'shared-check-failure',
					lastActivityAt: new Date(OPENED_AT.getTime() + 60_000),
					liveRunCount: 0,
					mergedRunCount: 0,
				},
			]);
			vi.mocked(listSharedCheckReportEpisodeIds).mockResolvedValue(
				new Map([['run-report', 'episode-1']]),
			);
			vi.mocked(readEpisodeRepairs).mockResolvedValue(
				new Map([
					[
						'episode-1',
						{
							repairWorkItemId: 'card-1',
							repairTaskId: '1500',
							repairAttempts: 1,
							repairMergedAt: null,
							repairExhaustedReportedAt: null,
							runs: [
								{
									phase: 'review',
									workItemUrl: null,
									producedPrUrl: null,
									reviewMergeOutcome: 'merged',
								},
							],
						},
					],
				]),
			);

			const [entry] = await caller.wip({});

			expect(listSharedCheckReportEpisodeIds).toHaveBeenCalledWith(['run-report']);
			expect(readEpisodeRepairs).toHaveBeenCalledWith(['episode-1']);
			expect(entry?.tickets[0]).toMatchObject({
				state: 'waiting-on-operator',
				operatorReason: 'failed',
				latestRunId: 'run-report',
				sharedCheckRepair: { state: 'merged' },
			});
		});

		it('lists holders without the repair, rather than failing, when its read fails', async () => {
			vi.mocked(listWipSlots).mockResolvedValue([slotRow()]);
			vi.mocked(listSharedCheckReportEpisodeIds).mockRejectedValue(new Error('db down'));

			const [entry] = await caller.wip({});

			expect(entry?.tickets[0]?.state).toBe('waiting-on-operator');
			expect(entry?.tickets[0]?.sharedCheckRepair).toBeUndefined();
		});

		it('links a holder’s pull request through its project’s own provider', async () => {
			vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
				createMockProjectRecord({ id: 'p1' }),
			]);
			vi.mocked(listWipSlots).mockResolvedValue([slotRow({ prNumber: '120' })]);
			vi.mocked(requireProjectSCMProvider).mockReturnValue({
				pullRequestUrl: (repo: string, pr: number | string) =>
					`https://gitlab.com/${repo}/-/merge_requests/${pr}`,
			} as unknown as ReturnType<typeof requireProjectSCMProvider>);

			const [entry] = await caller.wip({});

			expect(entry?.tickets[0]?.prUrl).toBe('https://gitlab.com/acme/widgets/-/merge_requests/120');
		});

		// Issue #1379: a pull request the review cap stopped on a refused approval reads
		// off its ledger, because that stop records no run.
		describe('review-cap stop', () => {
			function ledgerSlot(overrides: Partial<PullRequestReviewSlot> = {}): PullRequestReviewSlot {
				return {
					ordinal: 1,
					state: 'submitted',
					headSha: 'head-1',
					capOverrideGrantedAt: null,
					capOverrideConsumedAt: null,
					dispatchActive: false,
					superseded: false,
					...overrides,
				};
			}

			/** The superseded bound: every approval invalidated by the head moving. */
			function supersededSlots(): PullRequestReviewSlot[] {
				return Array.from({ length: REVIEW_SUPERSEDED_CAP }, (_, i) =>
					ledgerSlot({ headSha: `head-${i}`, superseded: true }),
				);
			}

			const CAPPED_REVIEW = makeRun({
				id: 'run-review',
				phase: 'review',
				status: 'completed',
				prNumber: '120',
				repository: 'acme/widgets',
				reviewVerdict: 'approve',
				reviewMergeOutcome: 'not-eligible',
				reviewOrdinal: 1,
			});

			/** The latest run is a later, completed Resolve conflicts — the reported case. */
			const RESOLVE_CONFLICTS: TaskActivityRow = {
				projectId: 'p1',
				repository: 'acme/widgets',
				taskId: '120',
				runId: 'run-resolve',
				phase: 'resolve-conflicts',
				status: 'completed',
				prNumber: '120',
				prTitle: null,
				workItemId: null,
				workItemTitle: null,
				workItemUrl: null,
				producedPrUrl: null,
				reviewVerdict: null,
				reviewAutomationOutcome: null,
				reviewMergeOutcome: null,
				failureDiagnosisKind: null,
				lastActivityAt: new Date(Date.now() - 60_000),
				liveRunCount: 0,
				mergedRunCount: 0,
			};

			beforeEach(() => {
				vi.mocked(listAllProjectRecordsFromDb).mockResolvedValue([
					createMockProjectRecord({ id: 'p1' }),
				]);
				vi.mocked(listWipSlots).mockResolvedValue([
					slotRow({ prNumber: '120' }),
					// A second slot on the same pull request is still one ledger read.
					slotRow({ taskId: '104', prNumber: '120' }),
				]);
				vi.mocked(listTaskActivitySince).mockResolvedValue([RESOLVE_CONFLICTS]);
				vi.mocked(getCompletedReviewRunForOrdinal).mockResolvedValue(CAPPED_REVIEW);
			});

			it('reads a capped approval as waiting on you, linked to its Review run', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(supersededSlots());

				const [entry] = await caller.wip({});

				expect(entry?.tickets[0]).toMatchObject({
					state: 'waiting-on-operator',
					operatorReason: 'review-cap-reached',
					actionRunId: 'run-review',
				});
				expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledExactlyOnceWith(
					'p1',
					'acme/widgets',
					'120',
				);
				expect(getCompletedReviewRunForOrdinal).toHaveBeenCalledExactlyOnceWith(
					'p1',
					'acme/widgets',
					'120',
					1,
				);
			});

			it('is not capped once an operator granted a review past the cap', async () => {
				const slots = supersededSlots();
				slots[0] = { ...ledgerSlot(slots[0]), capOverrideGrantedAt: new Date() };
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

				const [entry] = await caller.wip({});

				expect(entry?.tickets[0]?.state).toBe('waiting-on-pipeline');
				expect(entry?.tickets[0]?.actionRunId).toBeUndefined();
				expect(getCompletedReviewRunForOrdinal).not.toHaveBeenCalled();
			});

			it('is the pipeline’s once the forced review holds a slot above the verdict and is dispatched', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([
					...supersededSlots(),
					ledgerSlot({ ordinal: 2, state: 'pending', dispatchActive: true }),
				]);
				vi.mocked(listActiveDispatchTaskRefs).mockResolvedValue([
					{ projectId: 'p1', taskId: '120', phase: 'review' },
				]);

				const [entry] = await caller.wip({});

				expect(entry?.tickets[0]?.state).toBe('waiting-on-pipeline');
				expect(entry?.tickets[0]?.actionRunId).toBeUndefined();
				// The review in flight above the verdict settles it before any run read.
				expect(getCompletedReviewRunForOrdinal).not.toHaveBeenCalled();
			});

			it('is not capped for a Review run that did not approve into a refused merge', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(supersededSlots());
				vi.mocked(getCompletedReviewRunForOrdinal).mockResolvedValue({
					...CAPPED_REVIEW,
					reviewMergeOutcome: 'merged',
				});

				const [entry] = await caller.wip({});

				expect(entry?.tickets[0]?.actionRunId).toBeUndefined();
			});

			it('reports the pull request uncapped, without failing the view, when the ledger read fails', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockRejectedValue(new Error('db down'));

				const [entry] = await caller.wip({});

				expect(entry?.tickets).toHaveLength(2);
				expect(entry?.tickets[0]?.state).toBe('waiting-on-pipeline');
				expect(entry?.tickets[0]?.actionRunId).toBeUndefined();
			});
		});

		it('scopes every read to a chosen project', async () => {
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({ id: 'p1' }),
			);
			vi.mocked(listWipSlots).mockResolvedValue([slotRow()]);

			const entries = await caller.wip({ projectId: 'p1' });

			expect(entries).toHaveLength(1);
			// No limit configured — the project default.
			expect(entries[0]?.limit).toBe(1);
			expect(listWipSlots).toHaveBeenCalledWith(['p1']);
			expect(countWipLimitWaitsByRepository).toHaveBeenCalledWith(['p1']);
			expect(listActiveDispatchTaskRefs).toHaveBeenCalledWith(['p1']);
			expect(listTaskActivitySince).toHaveBeenCalledWith(
				expect.objectContaining({ projectIds: ['p1'] }),
			);
			expect(listAllProjectRecordsFromDb).not.toHaveBeenCalled();
		});
	});

	describe('queued', () => {
		it('names a wip-limit row’s repository in flight / limit (issue #1192)', async () => {
			const waiter = {
				jobId: 'dispatch-wip',
				projectId: 'p1',
				type: 'pm' as const,
				repo: 'acme/widgets',
				state: 'blocked' as const,
				phaseHint: 'planning' as const,
				waitReason: 'wip-limit' as const,
				priority: 10,
				enqueuedAt: '2026-07-17T10:00:00.000Z',
				availableAt: '2026-07-17T10:00:00.000Z',
			};
			const other = { ...waiter, jobId: 'dispatch-other', waitReason: 'task-in-flight' as const };
			vi.mocked(toQueuedRuns).mockReturnValue([waiter, other]);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({
					id: 'p1',
					repositories: [{ repo: 'acme/widgets', wipLimit: 2 }],
				}),
			);
			vi.mocked(listWipSlots).mockResolvedValue([
				{
					projectId: 'p1',
					repository: 'acme/widgets',
					taskId: '7',
					workItemId: null,
					workItemTitle: null,
					workItemUrl: null,
					openedPhase: 'planning',
					openedAt: new Date(),
					prNumber: null,
				},
			]);

			const result = await caller.queued({ projectId: 'p1' });

			expect(result.items).toEqual([{ ...waiter, wipUsage: { inFlight: 1, limit: 2 } }, other]);
			expect(listWipSlots).toHaveBeenCalledWith(['p1']);
		});

		it('reads no slots for a page with no wip-limit row', async () => {
			vi.mocked(toQueuedRuns).mockReturnValue([]);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));

			await caller.queued({ projectId: 'p1' });

			expect(listWipSlots).not.toHaveBeenCalled();
		});

		it('reads canonical waiting dispatches and enriches board jobs with backing metadata', async () => {
			const queuedItem = {
				jobId: 'dispatch-board',
				projectId: 'p1',
				type: 'pm' as const,
				state: 'prioritized' as const,
				phaseHint: 'board' as const,
				workItemNodeId: 'PVTI_item',
				contentType: 'Issue',
				priority: 10,
				enqueuedAt: '2026-07-17T10:00:00.000Z',
				availableAt: '2026-07-17T10:00:00.000Z',
			};
			const workItem = createMockWorkItem({
				title: 'Fix the widget',
				url: 'https://github.com/acme/widgets/issues/42',
				statusId: '61e4505c', // Planning status
			});
			const getWorkItem = vi.fn().mockResolvedValue(workItem);
			vi.mocked(toQueuedRuns).mockReturnValue([queuedItem]);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem }),
			} as never);

			const result = await caller.queued({});

			expect(result).toEqual({
				items: [
					{
						...queuedItem,
						workItemTitle: 'Fix the widget',
						workItemUrl: 'https://github.com/acme/widgets/issues/42',
						// The card's status maps to a phase, so the read model's `board` hint
						// stands and the row is queued work (issue #570).
						boardOutcome: 'starts-phase',
					},
				],
				noTrigger: [],
			});
			expect(listWaitingDispatches).toHaveBeenCalledWith(undefined);
			expect(getProjectByIdFromDb).toHaveBeenCalledWith('p1');
			expect(getPMProvider).toHaveBeenCalledWith('github-projects');
			expect(getWorkItem).toHaveBeenCalledWith('PVTI_item');
		});

		it('scopes the dispatch query to the requested project', async () => {
			vi.mocked(toQueuedRuns).mockReturnValue([]);

			await caller.queued({ projectId: 'p1' });

			expect(listWaitingDispatches).toHaveBeenCalledWith('p1');
		});

		it('returns the queued item when backing metadata cannot be resolved', async () => {
			const queuedItem = {
				jobId: 'dispatch-board-missing',
				projectId: 'missing-project',
				type: 'pm' as const,
				state: 'prioritized' as const,
				phaseHint: 'board' as const,
				workItemNodeId: 'PVTI_missing',
				priority: 10,
				enqueuedAt: '2026-07-17T10:00:00.000Z',
				availableAt: '2026-07-17T10:00:00.000Z',
			};
			vi.mocked(toQueuedRuns).mockReturnValue([queuedItem]);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

			// Fails open (issue #570): with no board read there is nothing proven about
			// the row, so it carries no `boardOutcome` and stays in the queue.
			expect(await caller.queued({})).toEqual({ items: [queuedItem], noTrigger: [] });
		});

		it('passes reviewGate metadata through unchanged alongside normal github enrichment (issue #275)', async () => {
			const queuedItem = {
				jobId: 'dispatch-review-gate',
				projectId: 'p1',
				type: 'scm' as const,
				providerId: 'github' as const,
				state: 'waiting' as const,
				phaseHint: 'review' as const,
				repo: 'acme/widgets',
				prNumber: '42',
				priority: 0,
				enqueuedAt: '2026-07-17T10:00:00.000Z',
				availableAt: '2026-07-17T10:00:00.000Z',
				reviewGate: {
					sourceEvent: 'checks' as const,
					sourceAction: 'completed',
					headSha: 'sha-fix',
				},
			};
			vi.mocked(toQueuedRuns).mockReturnValue([queuedItem]);
			// No project on file — enrichment can't resolve a backing work item, so
			// the item (reviewGate included) is returned exactly as the read model built it.
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

			expect(await caller.queued({})).toEqual({ items: [queuedItem], noTrigger: [] });
		});

		/**
		 * The SCM row's enrichment after issue #735: "which card backs this pull
		 * request?" is the contract's one-card lookup, not a whole-board read filtered
		 * down — and because this endpoint is polled every two seconds, the *miss* is
		 * cached as hard as the hit.
		 */
		describe('scm row enrichment', () => {
			/**
			 * One waiting SCM dispatch, enqueued far enough back that a fresh read outlives it.
			 *
			 * Every case below overrides `prNumber`: the enrichment cache is module state
			 * with no reset between tests, and its key is `<project>:<provider>:<pr>`, so
			 * two cases sharing a number would depend on declaration order to pass.
			 */
			function scmRow(overrides: Record<string, unknown> = {}) {
				return {
					jobId: 'dispatch-scm-enrich',
					projectId: 'p1',
					type: 'scm' as const,
					providerId: 'github' as const,
					state: 'waiting' as const,
					phaseHint: 'review' as const,
					repo: 'acme/widgets',
					prNumber: '42',
					priority: 0,
					enqueuedAt: '2026-07-17T10:00:00.000Z',
					availableAt: '2026-07-17T10:00:00.000Z',
					...overrides,
				};
			}

			it('asks for the card by repository and number, issue artifact first', async () => {
				const row = scmRow({ prNumber: '4040' });
				vi.mocked(toQueuedRuns).mockReturnValue([row]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
				const findWorkItemForArtifact = vi
					.fn()
					.mockResolvedValueOnce(undefined)
					.mockResolvedValueOnce({
						id: 'card-1',
						title: 'Wire triggers',
						url: 'https://github.com/acme/widgets/pull/42',
					});
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ findWorkItemForArtifact }),
				} as never);

				const result = await caller.queued({});

				expect(findWorkItemForArtifact).toHaveBeenNthCalledWith(1, {
					repository: 'acme/widgets',
					kind: 'issue',
					number: '4040',
				});
				expect(findWorkItemForArtifact).toHaveBeenNthCalledWith(2, {
					repository: 'acme/widgets',
					kind: 'pullRequest',
					number: '4040',
				});
				expect(result.items[0]).toMatchObject({
					workItemTitle: 'Wire triggers',
					workItemUrl: 'https://github.com/acme/widgets/pull/42',
					workItemNodeId: 'card-1',
				});
			});

			// A row recorded before its repository was: the URL suffix is all there is.
			it('falls back to the URL-suffix lookup for a row carrying no repository', async () => {
				vi.mocked(toQueuedRuns).mockReturnValue([
					scmRow({ jobId: 'dispatch-no-repo', repo: null, prNumber: '4141' }),
				]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
				const findWorkItemByUrlSuffix = vi.fn().mockResolvedValue(undefined);
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ findWorkItemByUrlSuffix }),
				} as never);

				await caller.queued({});

				expect(findWorkItemByUrlSuffix.mock.calls).toEqual([['/issues/4141'], ['/pull/4141']]);
			});

			// Issue #735: the common answer for an SCM row is "no card backs it", and it
			// used to be the one answer the cache never covered — so a polled endpoint
			// re-asked the provider forever. On a Jira board that lookup is a bounded
			// scan, which is the board-budget failure reached from the other direction.
			it('caches a miss, so a polled row does not re-ask the provider', async () => {
				const row = scmRow({ jobId: 'dispatch-cached-miss', prNumber: '4242' });
				vi.mocked(toQueuedRuns).mockReturnValue([row]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
				const findWorkItemForArtifact = vi.fn().mockResolvedValue(undefined);
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ findWorkItemForArtifact }),
				} as never);

				const first = await caller.queued({});
				const second = await caller.queued({});

				// Both kinds on the first poll, nothing at all on the second.
				expect(findWorkItemForArtifact).toHaveBeenCalledTimes(2);
				// And a cached miss leaves the row exactly as an uncached miss does.
				expect(first.items).toEqual([row]);
				expect(second.items).toEqual([row]);
			});

			// A row whose project is not on file was never *asked* about, so there is no
			// answer to cache — the distinction that keeps an unenrichable row from
			// poisoning the entry a later, enrichable read of the same PR would write.
			it('does not cache a row it could not read for', async () => {
				// Built before `getPMProvider` is stubbed: the project schema validates its
				// PM credential block against the real registry.
				const project = createMockProjectConfig({ id: 'p1' });
				const row = scmRow({ jobId: 'dispatch-no-project', prNumber: '4444' });
				vi.mocked(toQueuedRuns).mockReturnValue([row]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValueOnce(undefined);
				const findWorkItemForArtifact = vi
					.fn()
					.mockResolvedValue({ id: 'card-9', title: 'Found later' });
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ findWorkItemForArtifact }),
				} as never);

				expect((await caller.queued({})).items).toEqual([row]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

				expect((await caller.queued({})).items[0]).toMatchObject({ workItemNodeId: 'card-9' });
			});

			// A failed read is "unknown", not "nothing" — caching it would hide a
			// transient provider outage for the whole window.
			it('does not cache a failed read', async () => {
				const row = scmRow({ jobId: 'dispatch-failed-read', prNumber: '4343' });
				vi.mocked(toQueuedRuns).mockReturnValue([row]);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
				const findWorkItemForArtifact = vi.fn().mockRejectedValue(new Error('rate limit'));
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ findWorkItemForArtifact }),
				} as never);

				expect((await caller.queued({})).items).toEqual([row]);
				await caller.queued({});

				expect(findWorkItemForArtifact).toHaveBeenCalledTimes(2);
			});
		});

		it('maps the waiting dispatches with no per-project policy', async () => {
			vi.mocked(toQueuedRuns).mockReturnValue([]);

			await caller.queued({ projectId: 'p1' });
			await caller.queued({});

			expect(toQueuedRuns).toHaveBeenCalledTimes(2);
			for (const call of vi.mocked(toQueuedRuns).mock.calls) expect(call).toHaveLength(1);
		});

		// Issue #570: every board status change SWARM itself makes (Implementation
		// moving a card to `In progress` as a status report) and every human board
		// operation with no pipeline meaning (filing a card, reordering a column)
		// arrives as a durable board dispatch that cannot become a run. The board read
		// this enrichment already performs proves that, so such a row is reported apart
		// from the queue instead of listed as pending work under the running task's
		// title. Each test uses its own board node id: the read cache is module state
		// that outlives an individual test.
		describe('board dispatches proven to start no phase (issue #570)', () => {
			function boardItem(overrides: Partial<QueuedRun> = {}): QueuedRun {
				return {
					jobId: 'dispatch-board',
					projectId: 'p1',
					type: 'pm',
					providerId: 'github-projects',
					state: 'prioritized',
					phaseHint: 'board',
					workItemNodeId: 'PVTI_item',
					contentType: 'Issue',
					priority: 10,
					enqueuedAt: '2026-08-07T10:22:22.000Z',
					availableAt: '2026-08-07T10:22:22.000Z',
					...overrides,
				};
			}

			/** A card whose status maps to no pipeline phase — `In progress` (`47fc9ee4`). */
			function inProgressCard() {
				return createMockWorkItem({
					title: "Phase 4/6: Run the control-plane host's worker through the DB-free entrypoint",
					url: 'https://github.com/SmartTechBrewery/swarm/issues/551',
					statusId: '47fc9ee4',
				});
			}

			function stubBoardReads(getWorkItem: ReturnType<typeof vi.fn>) {
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
				vi.mocked(getPMProvider).mockReturnValue({
					createProvider: () => ({ getWorkItem }),
				} as never);
			}

			it('keeps such a dispatch out of the queue and reports it apart, still labelled board', async () => {
				const item = boardItem({ jobId: 'dispatch-echo', workItemNodeId: 'PVTI_echo' });
				const getWorkItem = vi.fn().mockResolvedValue(inProgressCard());
				vi.mocked(toQueuedRuns).mockReturnValue([item]);
				stubBoardReads(getWorkItem);

				const result = await caller.queued({});

				expect(result.items).toEqual([]);
				expect(result.noTrigger).toEqual([
					{
						...item,
						workItemTitle:
							"Phase 4/6: Run the control-plane host's worker through the DB-free entrypoint",
						workItemUrl: 'https://github.com/SmartTechBrewery/swarm/issues/551',
						boardOutcome: 'no-trigger',
					},
				]);
				// A decided case is never reported as an absence of knowledge: the phase
				// hint stays `board` and `unknown` is left for what the server can't decide.
				expect(result.noTrigger[0].phaseHint).toBe('board');
				// A view, not a lifecycle: the dispatch is read exactly as before and the
				// row it reports apart is neither cancelled nor otherwise touched.
				expect(listWaitingDispatches).toHaveBeenCalledWith(undefined);
				expect(cancelDispatchAndWake).not.toHaveBeenCalled();
				expect(cancelDispatchForRun).not.toHaveBeenCalled();
				expect(createAndPublishDispatch).not.toHaveBeenCalled();
			});

			it('never filters a dispatch the board no longer decides — a deferred retry or a resolved phase', async () => {
				const deferred = boardItem({
					jobId: 'dispatch-deferred',
					workItemNodeId: 'PVTI_deferred',
					phaseHint: 'implementation',
					runId: 'run-9',
					state: 'delayed',
				});
				const resolved = boardItem({
					jobId: 'dispatch-resolved',
					workItemNodeId: 'PVTI_resolved',
					phaseHint: 'planning',
				});
				// Both cards sit in `In progress` — for the deferred Implementation retry
				// because that phase itself moved the card there.
				const getWorkItem = vi.fn().mockResolvedValue(inProgressCard());
				vi.mocked(toQueuedRuns).mockReturnValue([deferred, resolved]);
				stubBoardReads(getWorkItem);

				const result = await caller.queued({});

				expect(result.noTrigger).toEqual([]);
				expect(result.items.map((row) => row.jobId)).toEqual([
					'dispatch-deferred',
					'dispatch-resolved',
				]);
				expect(result.items.every((row) => row.boardOutcome === undefined)).toBe(true);
			});

			it('re-reads the board for a dispatch enqueued after the cached read, so a fresh trigger is never hidden', async () => {
				vi.useFakeTimers();
				try {
					vi.setSystemTime(new Date('2026-08-07T10:22:22.000Z'));
					const getWorkItem = vi
						.fn()
						.mockResolvedValueOnce(inProgressCard())
						// The same card, now dragged to `Ready` (`61e4505c` — the `todo` key
						// Implementation is triggered from).
						.mockResolvedValueOnce(createMockWorkItem({ statusId: '61e4505c' }));
					stubBoardReads(getWorkItem);
					vi.mocked(toQueuedRuns).mockReturnValue([
						boardItem({
							jobId: 'dispatch-echo',
							workItemNodeId: 'PVTI_shared',
							enqueuedAt: '2026-08-07T10:22:22.000Z',
						}),
					]);

					const echo = await caller.queued({});
					expect(echo.items).toEqual([]);
					expect(echo.noTrigger).toHaveLength(1);

					// Five seconds later — well inside the 30 s read cache — the operator
					// drags the card to Ready and its webhook lands as a new dispatch. The
					// cached `no-trigger` says nothing about a dispatch that didn't exist
					// when it was taken, so this one must not inherit it.
					vi.setSystemTime(new Date('2026-08-07T10:22:32.000Z'));
					vi.mocked(toQueuedRuns).mockReturnValue([
						boardItem({
							jobId: 'dispatch-todo',
							workItemNodeId: 'PVTI_shared',
							enqueuedAt: '2026-08-07T10:22:27.000Z',
						}),
					]);

					const trigger = await caller.queued({});
					expect(trigger.noTrigger).toEqual([]);
					expect(trigger.items).toHaveLength(1);
					expect(trigger.items[0].boardOutcome).toBe('starts-phase');
					expect(getWorkItem).toHaveBeenCalledTimes(2);
				} finally {
					vi.useRealTimers();
				}
			});
		});
	});

	describe('getById', () => {
		it('returns the run when getRunByIdFromDb resolves one', async () => {
			const nextRetryAt = new Date('2026-07-10T00:30:00Z');
			const run = makeRun({
				id: 'run-1',
				nextRetryAt,
				workItemTitle: 'Fix the widget',
				workItemUrl: 'https://github.com/acme/widgets/issues/103',
			});
			vi.mocked(getRunByIdFromDb).mockResolvedValue(run);

			const result = await caller.getById({ id: 'run-1' });
			expect(result).toEqual({
				...run,
				attribution: null,
				preservedWorker: null,
				maxContinuations: null,
				maxContinuationsWithoutProgress: null,
				pendingRequest: null,
				retryScheduled: null,
				lateResultAccepted: null,
				reviewCapSpent: null,
				reviewCapOverrideOutstanding: null,
				reviewCapStop: null,
				resolveProblemAttempts: [],
				resolveProblemTicket: null,
				sharedCheckRepair: null,
			});
			expect(result.nextRetryAt).toEqual(nextRetryAt);
			expect(getRunByIdFromDb).toHaveBeenCalledWith('run-1');
			expect(readEpisodeRepairs).not.toHaveBeenCalled();
		});

		describe('shared check failure repair (issue #1493)', () => {
			const REPORT_DIAGNOSIS = {
				kind: 'shared-check-failure' as const,
				title: 'One check is failing on several pull requests',
				message: 'Check Verify fails on several approved pull requests at once (#10, #11).',
				recovery: 'Fix or de-flake the check on the base branch.',
			};

			it("reads the report's episode repair from the episode row", async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						status: 'failed',
						failureDiagnosis: { ...REPORT_DIAGNOSIS, episodeId: 'episode-1' },
					}),
				);
				vi.mocked(readEpisodeRepairs).mockResolvedValue(
					new Map([
						[
							'episode-1',
							{
								repairWorkItemId: 'card-1',
								repairTaskId: '1500',
								repairAttempts: 1,
								repairMergedAt: null,
								repairExhaustedReportedAt: null,
								runs: [
									{
										phase: 'implementation',
										workItemUrl: 'https://github.com/acme/widgets/issues/1500',
										producedPrUrl: 'https://github.com/acme/widgets/pull/1501',
										reviewMergeOutcome: null,
									},
								],
							},
						],
					]),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(readEpisodeRepairs).toHaveBeenCalledWith(['episode-1']);
				expect(result.sharedCheckRepair).toEqual({
					state: 'in-progress',
					workItemUrl: 'https://github.com/acme/widgets/issues/1500',
					prUrl: 'https://github.com/acme/widgets/pull/1501',
				});
			});

			it("reads exhausted once the episode's repair attempts ran out", async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						status: 'failed',
						failureDiagnosis: { ...REPORT_DIAGNOSIS, episodeId: 'episode-1' },
					}),
				);
				vi.mocked(readEpisodeRepairs).mockResolvedValue(
					new Map([
						[
							'episode-1',
							{
								repairWorkItemId: 'card-2',
								repairTaskId: '1502',
								repairAttempts: 2,
								repairMergedAt: null,
								repairExhaustedReportedAt: new Date('2026-12-24T08:00:00Z'),
								runs: [],
							},
						],
					]),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.sharedCheckRepair).toEqual({ state: 'exhausted' });
			});

			it('reads nothing for a report written before it named its episode', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ status: 'failed', failureDiagnosis: REPORT_DIAGNOSIS }),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.sharedCheckRepair).toBeNull();
				expect(readEpisodeRepairs).not.toHaveBeenCalled();
			});

			it('shows the report without the repair, rather than failing, when the read fails', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						status: 'failed',
						failureDiagnosis: { ...REPORT_DIAGNOSIS, episodeId: 'episode-1' },
					}),
				);
				vi.mocked(readEpisodeRepairs).mockRejectedValue(new Error('db down'));

				const result = await caller.getById({ id: 'run-1' });

				expect(result.sharedCheckRepair).toBeNull();
			});
		});

		it("lists the run's Resolve problem attempts (issue #1395)", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			const attempt = {
				id: 'run-2',
				status: 'failed' as const,
				error: 'unresolved: still stuck',
				startedAt: new Date('2026-07-10T01:00:00Z'),
				completedAt: new Date('2026-07-10T01:05:00Z'),
			};
			vi.mocked(listResolveProblemAttempts).mockResolvedValueOnce([attempt]);

			const result = await caller.getById({ id: 'run-1' });

			expect(listResolveProblemAttempts).toHaveBeenCalledWith('run-1');
			expect(result.resolveProblemAttempts).toEqual([attempt]);
		});

		it("names a ticket attempt's stuck ticket from its own stored job (issue #1428)", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-2',
					phase: 'resolve-problem',
					jobPayload: {
						type: 'resolve-problem',
						projectId: 'proj-1',
						repository: 'acme/widgets',
						ticket: {
							taskId: '1428',
							reason: 'stalled',
							slotOpenedAt: '2026-11-12T06:00:00.000Z',
							prNumber: '7',
						},
					},
				}),
			);

			const result = await caller.getById({ id: 'run-2' });

			expect(result.resolveProblemTicket).toEqual({
				taskId: '1428',
				reason: 'stalled',
				slotOpenedAt: '2026-11-12T06:00:00.000Z',
			});
		});

		it('names no stuck ticket for a run attempt on a failed run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-2',
					phase: 'resolve-problem',
					jobPayload: {
						type: 'resolve-problem',
						projectId: 'proj-1',
						failedRunId: '00000000-0000-4000-8000-000000000001',
					},
				}),
			);

			const result = await caller.getById({ id: 'run-2' });

			expect(result.resolveProblemTicket).toBeNull();
		});

		it('throws NOT_FOUND when getRunByIdFromDb resolves undefined', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.getById({ id: 'missing' })).rejects.toThrowError(
				expect.objectContaining({
					code: 'NOT_FOUND',
					message: 'Run with ID "missing" not found',
				}),
			);
		});

		// Attribution enrichment (ADR-004 §4, issue #446).
		describe('attribution', () => {
			const WORKER = {
				id: 'worker-1',
				ownerUserId: 'user-1',
				displayName: 'alice-macbook',
				capabilities: ['claude' as const],
				// No declaration (issue #783), so the probe is the effective set.
				probedCapabilities: ['claude' as const],
				declaredCapabilities: null,
				supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
				repositories: [],
				hostname: null,
				drainingSince: null,
				update: null,
				version: null,
				worktreeSweep: null,
				build: null,
				supervision: 'unknown' as const,
				createdAt: new Date(0),
				updatedAt: new Date(0),
			};
			const OWNER: SwarmUser = {
				id: 'user-1',
				identifier: 'alice@example.com',
				displayName: 'Alice Example',
				instanceAdmin: false,
				createdAt: new Date(0),
				updatedAt: new Date(0),
			};

			it('resolves both display names for a run dispatched to a federated worker', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', workerId: 'worker-1', workerUserId: 'user-1' }),
				);
				vi.mocked(getWorker).mockResolvedValue(WORKER);
				vi.mocked(getUserById).mockResolvedValue(OWNER);

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toEqual({
					workerId: 'worker-1',
					workerName: 'alice-macbook',
					userId: 'user-1',
					userDisplayName: 'Alice Example',
				});
				expect(getWorker).toHaveBeenCalledWith('worker-1');
				expect(getUserById).toHaveBeenCalledWith('user-1');
			});

			it('returns null attribution — and skips both lookups — for a run with no recorded worker', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toBeNull();
				expect(getWorker).not.toHaveBeenCalled();
				expect(getUserById).not.toHaveBeenCalled();
			});

			it("falls back to the worker row's owner for a historical row with no worker_user_id", async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', workerId: 'worker-1', workerUserId: null }),
				);
				vi.mocked(getWorker).mockResolvedValue(WORKER);
				vi.mocked(getUserById).mockResolvedValue(OWNER);

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toEqual({
					workerId: 'worker-1',
					workerName: 'alice-macbook',
					userId: 'user-1',
					userDisplayName: 'Alice Example',
				});
				expect(getUserById).toHaveBeenCalledWith('user-1');
			});

			it('degrades to null names when the worker and user rows are gone', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', workerId: 'worker-gone', workerUserId: 'user-gone' }),
				);
				vi.mocked(getWorker).mockResolvedValue(undefined);
				vi.mocked(getUserById).mockResolvedValue(undefined);

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toEqual({
					workerId: 'worker-gone',
					workerName: null,
					userId: 'user-gone',
					userDisplayName: null,
				});
			});

			// Issue #971 — the machine is a maintenance run's whole subject, and deleting a
			// worker nulls `worker_id`. Retiring a machine is exactly when its update history
			// is read, so the name the run recorded is what the detail page falls back to.
			it('names a retired machine from the maintenance run itself', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						kind: 'worker-update',
						phase: 'worker-update',
						repository: null,
						taskId: null,
						workerId: null,
						workerUserId: 'user-1',
						maintenanceMachine: 'studio-mac',
						maintenanceTarget: 'main',
					}),
				);
				vi.mocked(getUserById).mockResolvedValue(OWNER);

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toEqual({
					workerId: null,
					workerName: 'studio-mac',
					userId: 'user-1',
					userDisplayName: 'Alice Example',
				});
				expect(getWorker).not.toHaveBeenCalled();
			});

			// The live row wins where it resolves, so a rename shows through; the recorded
			// name is the fallback, never the override.
			it('prefers the live machine name over the one the run recorded', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						kind: 'worker-update',
						workerId: 'worker-1',
						workerUserId: 'user-1',
						maintenanceMachine: 'studio-mac-as-named-then',
					}),
				);
				vi.mocked(getWorker).mockResolvedValue(WORKER);
				vi.mocked(getUserById).mockResolvedValue(OWNER);

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution?.workerName).toBe('alice-macbook');
			});

			it('degrades to the recorded ids instead of failing the page when a lookup throws', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', workerId: 'worker-1', workerUserId: 'user-1' }),
				);
				vi.mocked(getWorker).mockRejectedValue(new Error('identity store unreachable'));

				const result = await caller.getById({ id: 'run-1' });
				expect(result.attribution).toEqual({
					workerId: 'worker-1',
					workerName: null,
					userId: 'user-1',
					userDisplayName: null,
				});
			});
		});

		// The Tier 2 continuation ceiling (issue #504) and no-progress stall limit
		// (issue #1256) the dashboard shows the spent count and streak against.
		// Resolved server-side so neither `pipeline.*` default is re-declared in the
		// web bundle.
		describe('maxContinuations', () => {
			it("resolves the project's configured limits for a checkpointed run", async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'checkpointed',
						checkpoint: CHECKPOINT,
						continuationCount: 3,
						continuationProgressCount: 2,
						continuationNoProgressStreak: 1,
					}),
				);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(
					createMockProjectConfig({
						id: 'p1',
						pipeline: { maxContinuations: 5, maxContinuationsWithoutProgress: 3 },
					}),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.maxContinuations).toBe(5);
				expect(result.maxContinuationsWithoutProgress).toBe(3);
				expect(result.checkpoint).toEqual(CHECKPOINT);
				expect(result.continuationCount).toBe(3);
				expect(result.continuationProgressCount).toBe(2);
				expect(result.continuationNoProgressStreak).toBe(1);
				expect(getProjectByIdFromDb).toHaveBeenCalledTimes(1);
			});

			it('falls back to the coded default when the project configures none', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'checkpointed', checkpoint: CHECKPOINT }),
				);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					maxContinuations: DEFAULT_MAX_CONTINUATIONS,
					maxContinuationsWithoutProgress: DEFAULT_MAX_CONTINUATIONS_WITHOUT_PROGRESS,
				});
			});

			it('reports null — and skips the project read — for a run with no checkpoint', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
				});
				expect(getProjectByIdFromDb).not.toHaveBeenCalled();
			});

			it('reports null limits when the project no longer resolves', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'checkpointed', checkpoint: CHECKPOINT }),
				);
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
				});
			});

			it('degrades to the count alone instead of failing the page when the project read throws', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'checkpointed', checkpoint: CHECKPOINT }),
				);
				vi.mocked(getProjectByIdFromDb).mockRejectedValue(new Error('db unreachable'));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
				});
			});
		});

		// The accepted-but-not-yet-effective operator request the dashboard disables
		// and relabels its Terminate / Reset & restart button on (issue #561).
		// Derived from durable facts written at request time, so the state survives a
		// reload and is identical for every viewer — never the mutation's lifetime.
		describe('pendingRequest', () => {
			const RUNNING = {
				status: 'running',
				startedAt: new Date('2026-07-10T00:00:00Z'),
				timeoutMs: 1_800_000,
			};

			it('reports an outstanding termination for a running run whose cancellation marker is set', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...RUNNING }));
				vi.mocked(isRunCancellationRequested).mockResolvedValue(true);
				vi.mocked(getRunCancellationOrigin).mockResolvedValue({
					source: 'dashboard',
					requestedAt: '2026-07-10T00:05:00.000Z',
				});

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toEqual({
					action: 'terminate',
					requestedAt: '2026-07-10T00:05:00.000Z',
					// startedAt + timeoutMs — the outer bound the operator can see.
					waitUntil: '2026-07-10T00:30:00.000Z',
				});
				expect(isRunCancellationRequested).toHaveBeenCalledWith('run-1');
			});

			it('still reports the wait for a marker-only cancellation, without inventing a request time', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...RUNNING }));
				vi.mocked(isRunCancellationRequested).mockResolvedValue(true);
				vi.mocked(getRunCancellationOrigin).mockResolvedValue(null);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toEqual({
					action: 'terminate',
					requestedAt: null,
					waitUntil: '2026-07-10T00:30:00.000Z',
				});
			});

			it('reports no bound for a running run that records no agent timeout', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', ...RUNNING, timeoutMs: null }),
				);
				vi.mocked(isRunCancellationRequested).mockResolvedValue(true);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toMatchObject({ action: 'terminate', waitUntil: null });
			});

			it('reports null — and reads neither the origin nor the dispatch — for an uncancelled running run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...RUNNING }));

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toBeNull();
				expect(getRunCancellationOrigin).not.toHaveBeenCalled();
				expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
			});

			it('reports the machine holding a preserved checkout, flagged as waiting on the pin', async () => {
				// Issue #567: the run says which machine it is waiting for, to every viewer,
				// for as long as the unbounded wait lasts.
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'checkpointed', recovery: { preservedWorkerId: 'w-1' } }),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'retry-scheduled', waitReason: 'preserved-worker' }),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.preservedWorker).toEqual({
					state: 'preserved',
					workerId: 'w-1',
					workerName: 'm3_pro_tp',
					waiting: true,
					waitEndsAt: null,
				});
			});

			// Issue #1141: the bounded wait for a machine that lost its transport must not
			// read as "does not time out" on the run detail, so its end is reported.
			it('reports when SWARM stops waiting for a pinned machine that lost its transport', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'checkpointed',
						recovery: { preservedWorkerId: 'w-1', transportLostWorkerIds: ['w-1'] },
					}),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({
						state: 'retry-scheduled',
						waitReason: 'preserved-worker',
						jobPayload: createMockPmWebhookJob({
							runId: 'run-1',
							recoveryMode: 'checkpoint',
							preservedWorkerLostTransportAt: '2026-10-27T01:00:00.000Z',
						}),
					}),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.preservedWorker).toMatchObject({
					waiting: true,
					waitEndsAt: '2026-10-28T01:00:00.000Z',
				});
			});

			it('keeps the wait unbounded once the lost machine came back and served the run', async () => {
				// The sticky list still names the machine, but the waiting payload carries no
				// loss: a later attempt ran on it, so this is #567's wait again.
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'checkpointed',
						recovery: { preservedWorkerId: 'w-1', transportLostWorkerIds: ['w-1'] },
					}),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'retry-scheduled', waitReason: 'preserved-worker' }),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.preservedWorker).toMatchObject({ waiting: true, waitEndsAt: null });
			});

			it('does not report a pinned run as waiting when the pin is not what blocks it', async () => {
				// An ordinary rate-limit deferral also preserves its checkout and records a
				// machine; its retry is on a timer, so the "never expires" copy must not fire.
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'deferred', recovery: { preservedWorkerId: 'w-1' } }),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'retry-scheduled', waitReason: 'rate-limit' }),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.preservedWorker).toMatchObject({ waiting: false });
			});

			it('names the machine whose late result settled the run (issue #1076)', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'completed',
						recovery: { lateResultAcceptedFromWorkerId: 'w-1' },
					}),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.lateResultAccepted).toEqual({ workerId: 'w-1', workerName: 'm3_pro_tp' });
				expect(result.preservedWorker).toBeNull();
			});

			it('reports the late-result machine by id when its lookup fails', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'completed',
						recovery: { lateResultAcceptedFromWorkerId: 'w-1' },
					}),
				);
				vi.mocked(getWorker).mockRejectedValue(new Error('db unreachable'));

				const result = await caller.getById({ id: 'run-1' });

				expect(result.lateResultAccepted).toEqual({ workerId: 'w-1', workerName: null });
			});

			it('reports an abandoned machine as history, without consulting the queue', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'completed', recovery: { abandonedWorkerId: 'w-1' } }),
				);
				vi.mocked(getWorker).mockResolvedValue({ id: 'w-1', displayName: 'm3_pro_tp' } as never);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.preservedWorker).toEqual({
					state: 'abandoned',
					workerId: 'w-1',
					workerName: 'm3_pro_tp',
					waiting: false,
					waitEndsAt: null,
				});
				expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
			});

			it('reports null for a completed run without consulting the cancellation marker', async () => {
				// The settle is what clears the pending state, so a stale marker left on a
				// finished run must never keep the UI waiting.
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'completed' }),
				);
				vi.mocked(isRunCancellationRequested).mockResolvedValue(true);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toBeNull();
				expect(isRunCancellationRequested).not.toHaveBeenCalled();
				expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
			});

			it('reports an outstanding restart for a failed run whose replacement dispatch is still waiting', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({
						state: 'pending',
						waitReason: 'manual-retry',
						updatedAt: new Date('2026-07-10T00:07:00Z'),
					}),
				);

				const result = await caller.getById({ id: 'run-1' });

				expect(result.pendingRequest).toEqual({
					action: 'restart',
					requestedAt: '2026-07-10T00:07:00.000Z',
					waitUntil: null,
				});
			});

			it("leaves Reset available for an ordinary deferred run, whose automatic retry isn't an operator request", async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'retry-scheduled', waitReason: 'rate-limit' }),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					pendingRequest: null,
				});
			});

			it('clears the pending restart once a worker has claimed the dispatch', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'checkpointed' }),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'leased', waitReason: 'manual-retry' }),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					pendingRequest: null,
				});
			});

			it('reports no request rather than failing the page when the durable read throws', async () => {
				const run = makeRun({ id: 'run-1', status: 'failed' });
				vi.mocked(getRunByIdFromDb).mockResolvedValue(run);
				vi.mocked(getActiveDispatchByRunId).mockRejectedValue(new Error('db unreachable'));

				await expect(caller.getById({ id: 'run-1' })).resolves.toEqual({
					...run,
					attribution: null,
					preservedWorker: null,
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
					pendingRequest: null,
					retryScheduled: null,
					lateResultAccepted: null,
					reviewCapSpent: null,
					reviewCapOverrideOutstanding: null,
					reviewCapStop: null,
					resolveProblemAttempts: [],
					resolveProblemTicket: null,
					sharedCheckRepair: null,
				});
			});
		});

		// Issue #1017: `next_retry_at` survives the death of the attempt it named, so
		// the detail page is told whether a dispatch still stands behind it rather than
		// left to read a past timestamp as "still waiting".
		describe('retryScheduled', () => {
			it('is true for a deferred run whose dispatch is still active', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({ state: 'retry-scheduled' }),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: true,
				});
			});

			it('is false for a deferred run whose dispatch settled terminally', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'deferred',
						nextRetryAt: new Date('2026-09-16T09:40:28Z'),
					}),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: false,
				});
			});

			// Issue #1049: a retried Review (or Respond-to-CI) whose trigger deferred to
			// its own coalesced recheck is backed by a dispatch that carries no `runId` —
			// it is found by the coalesce key, rebuilt from the run's own stored event.
			function makeRecheckWaiter(phase: 'review' | 'respond-to-ci', taskId: string): RunRow {
				return makeRun({
					id: 'run-1',
					status: 'deferred',
					phase,
					taskId,
					prNumber: '405',
					repository: 'acme/platform',
					nextRetryAt: new Date('2026-09-28T12:00:30Z'),
					jobPayload: {
						type: 'scm',
						providerId: 'github',
						projectId: 'p1',
						event: {
							kind: 'checks',
							repoFullName: 'acme/platform',
							isCommentEvent: false,
							workItemId: '405',
							headSha: '2dd42fb',
						},
					},
				});
			}

			it.each([
				['review', '405'],
				['respond-to-ci', '405-ci'],
			] as const)('is true for a deferred %s run waiting on an unlinked recheck', async (phase, taskId) => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRecheckWaiter(phase, taskId));
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(hasActiveDispatchForCoalesceKeys).mockResolvedValue(true);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: true,
				});
				expect(hasActiveDispatchForCoalesceKeys).toHaveBeenCalledWith([
					'check-suite:acme/platform:405:2dd42fb',
					'review-mergeability:acme/platform:405:2dd42fb:checks',
				]);
			});

			it('is false once the recheck chain the run waited on has ended', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRecheckWaiter('review', '405'));
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(hasActiveDispatchForCoalesceKeys).mockResolvedValue(false);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: false,
				});
			});

			it('never looks for a recheck behind a phase no recheck re-adopts', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', status: 'deferred', phase: 'implementation' }),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: false,
				});
				expect(hasActiveDispatchForCoalesceKeys).not.toHaveBeenCalled();
			});

			it('reports no verdict for a status that has no scheduled retry', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'running' }));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: null,
				});
			});

			it('reports no verdict rather than a wrong one when the dispatch read throws', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
				vi.mocked(getActiveDispatchByRunId).mockRejectedValue(new Error('db unreachable'));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					retryScheduled: null,
				});
			});
		});

		// Issue #1038: the cap stop that leaves no run behind. The answer belongs to
		// the *pull request's* ledger, so it is resolved here rather than stored on the
		// run — and only for a completed, ledgered Review run, which is the cost gate.
		describe('reviewCapSpent', () => {
			function slot(overrides: Partial<PullRequestReviewSlot> = {}): PullRequestReviewSlot {
				return {
					ordinal: 1,
					state: 'submitted',
					headSha: 'head-1',
					capOverrideGrantedAt: null,
					capOverrideConsumedAt: null,
					// Meaningful only on a `pending` slot, so each case that turns on it
					// says so itself.
					dispatchActive: false,
					superseded: false,
					...overrides,
				};
			}

			/** A spent allowance: one submitted slot per permitted verdict. */
			function spentSlots(): PullRequestReviewSlot[] {
				return Array.from({ length: REVIEW_VERDICT_CAP }, (_, i) =>
					slot({ ordinal: i + 1, headSha: `head-${i}` }),
				);
			}

			const REVIEW_RUN = {
				status: 'completed',
				phase: 'review',
				prNumber: '262',
				reviewVerdict: 'approve',
				reviewOrdinal: REVIEW_VERDICT_CAP,
			};

			it('is true for the last permitted verdict on a pull request whose allowance is spent', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(spentSlots());

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: true,
				});
				// Scoped to the run's own repository (issue #683), never the project's.
				expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledWith(
					'p1',
					'SmartTechBrewery/swarm',
					'262',
				);
			});

			it('is false while the pull request still has a slot free', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: REVIEW_VERDICT_CAP - 1 }),
				);
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(
					spentSlots().slice(0, REVIEW_VERDICT_CAP - 1),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: false,
				});
			});

			// Issue #511: an unconsumed grant is an extra slot the next reservation may
			// take, so the operator has already acted and nothing is stuck.
			it('is false while an unconsumed operator grant is outstanding', async () => {
				const slots = spentSlots();
				slots[REVIEW_VERDICT_CAP - 1] = {
					...slots[REVIEW_VERDICT_CAP - 1],
					capOverrideGrantedAt: new Date(),
				};
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: false,
				});
			});

			/**
			 * The ledger a redeemed grant leaves: the allowance spent, the grant
			 * consumed, this run still holding the last submitted verdict, and one
			 * reservation above it — whose owning dispatch is or is not still due to run.
			 */
			function redeemedGrantSlots(dispatchActive: boolean): PullRequestReviewSlot[] {
				const slots = spentSlots();
				slots[REVIEW_VERDICT_CAP - 1] = {
					...slots[REVIEW_VERDICT_CAP - 1],
					capOverrideGrantedAt: new Date(),
					capOverrideConsumedAt: new Date(),
				};
				return [
					...slots,
					slot({
						ordinal: REVIEW_VERDICT_CAP + 1,
						state: 'pending',
						headSha: 'head-next',
						dispatchActive,
					}),
				];
			}

			// Issue #1038 review pass 1: a grant is spent by the reservation it pays for,
			// so the ledger reads as a full allowance with no outstanding grant the moment
			// the granted Review starts. The pending slot above this verdict is the only
			// thing saying an operator has already acted.
			it('is false while the review a consumed grant bought is still in flight', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(redeemedGrantSlots(true));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: false,
				});
			});

			// Issue #1038 review pass 2: the same ledger, but the granted Review's
			// dispatch has settled without submitting. Nothing is coming — a capped pull
			// request makes no further reservation, so nothing will clear the relic
			// either — and the run is exactly as stopped as before the operator acted.
			it('is true when the reservation above it is a relic of a dead dispatch', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(redeemedGrantSlots(false));

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: true,
				});
			});

			it('is false for an earlier verdict on a capped pull request', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
				);
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(spentSlots());

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: false,
				});
			});

			// The cost gate: every run the question does not apply to answers `null`
			// with no ledger read at all.
			it.each([
				['a non-Review phase', { phase: 'implementation' }],
				['a Review run still in progress', { status: 'running' }],
				['a Review run whose verdict was never ledgered', { reviewOrdinal: null }],
				['a Review run with no pull request recorded', { prNumber: null }],
			])('reports null — and reads no ledger — for %s', async (_label, overrides) => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', ...REVIEW_RUN, ...overrides }),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: null,
				});
				expect(listActiveReviewSlotsForPullRequest).not.toHaveBeenCalled();
			});

			it('reports no verdict rather than failing the page when the ledger read throws', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
				vi.mocked(listActiveReviewSlotsForPullRequest).mockRejectedValue(
					new Error('db unreachable'),
				);

				await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
					reviewCapSpent: null,
				});
			});

			/**
			 * Issue #1040: the window "Force re-review" leaves behind — the extra slot
			 * granted, nothing having spent it yet. `reviewCapSpent` is false there (an
			 * operator has acted), so this second fact is what keeps the callout hosting
			 * the force button, and its success report, on screen.
			 */
			describe('reviewCapOverrideOutstanding', () => {
				/** A spent allowance carrying the grant a force just wrote. */
				function grantedSlots(): PullRequestReviewSlot[] {
					const slots = spentSlots();
					slots[REVIEW_VERDICT_CAP - 1] = {
						...slots[REVIEW_VERDICT_CAP - 1],
						capOverrideGrantedAt: new Date(),
					};
					return slots;
				}

				it('is true while the granted slot is unspent, where reviewCapSpent is false', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(grantedSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: false,
						reviewCapOverrideOutstanding: true,
					});
					// Both facts, one indexed read.
					expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledTimes(1);
				});

				// The stop itself: no grant yet, so nothing is outstanding and the two
				// facts never claim the same run.
				it('is false on the untouched cap stop', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(spentSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: true,
						reviewCapOverrideOutstanding: false,
					});
				});

				// Once the forced Review has taken the slot, SWARM is visibly working on
				// the pull request and both callout states retire.
				it('is false once the granted review has consumed it and is in flight', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(
						redeemedGrantSlots(true),
					);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: false,
						reviewCapOverrideOutstanding: false,
					});
				});

				it('is false for an earlier verdict on the same pull request', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
					);
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(grantedSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapOverrideOutstanding: false,
					});
				});

				// Same cost gate and same failure posture as its sibling.
				it('reports null for a run the question does not apply to', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, phase: 'implementation' }),
					);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapOverrideOutstanding: null,
						reviewCapStop: null,
					});
					expect(listActiveReviewSlotsForPullRequest).not.toHaveBeenCalled();
				});

				it('reports null rather than failing the page when the ledger read throws', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockRejectedValue(
						new Error('db unreachable'),
					);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapOverrideOutstanding: null,
						reviewCapStop: null,
					});
				});
			});

			/**
			 * Issue #1080: which of the two bounds stopped the pull request, so the
			 * callout tells "every verdict was spent" apart from "the head kept moving".
			 */
			describe('reviewCapStop', () => {
				/** A pull request stopped by superseded approvals alone: no counted verdict spent. */
				function supersededSlots(): PullRequestReviewSlot[] {
					return Array.from({ length: REVIEW_SUPERSEDED_CAP }, (_, i) =>
						slot({ ordinal: 1, headSha: `head-${i}`, superseded: true }),
					);
				}

				it('is verdict-cap for a pull request stopped by counted verdicts', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(spentSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: true,
						reviewCapStop: 'verdict-cap',
					});
					// Three facts, still one indexed read.
					expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledTimes(1);
				});

				it('is superseded-bound for a pull request stopped by its head moving', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
					);
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(supersededSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: true,
						reviewCapStop: 'superseded-bound',
					});
					expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledTimes(1);
				});

				it('is null while the pull request still has allowance left', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
					);
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(
						supersededSlots().slice(0, REVIEW_SUPERSEDED_CAP - 1),
					);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapSpent: false,
						reviewCapStop: null,
					});
				});

				// The callout stays mounted through its own force (issue #1040), so the
				// stop it names must survive the grant too.
				it('keeps naming the bound while a forced review is outstanding', async () => {
					const slots = supersededSlots();
					slots[REVIEW_SUPERSEDED_CAP - 1] = {
						...slots[REVIEW_SUPERSEDED_CAP - 1],
						capOverrideGrantedAt: new Date(),
					};
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
					);
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapOverrideOutstanding: true,
						reviewCapStop: 'superseded-bound',
					});
				});

				it('is null once the granted review is in flight', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', ...REVIEW_RUN }));
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(
						redeemedGrantSlots(true),
					);

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapStop: null,
					});
				});

				it('is null for an earlier verdict on a capped pull request', async () => {
					vi.mocked(getRunByIdFromDb).mockResolvedValue(
						makeRun({ id: 'run-1', ...REVIEW_RUN, reviewOrdinal: 1 }),
					);
					vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(spentSlots());

					await expect(caller.getById({ id: 'run-1' })).resolves.toMatchObject({
						reviewCapStop: null,
					});
				});
			});
		});
	});

	describe('prStatus (issue #1342)', () => {
		const PR = { projectId: 'p1', repository: 'SmartTechBrewery/swarm', prNumber: 262 };

		function slot(overrides: Partial<PullRequestReviewSlot> = {}): PullRequestReviewSlot {
			return {
				ordinal: 1,
				state: 'submitted',
				headSha: 'head-1',
				capOverrideGrantedAt: null,
				capOverrideConsumedAt: null,
				dispatchActive: false,
				superseded: false,
				...overrides,
			};
		}

		/** One submitted slot per permitted verdict — the verdict cap reached. */
		function cappedSlots(): PullRequestReviewSlot[] {
			return Array.from({ length: REVIEW_VERDICT_CAP }, (_, i) =>
				slot({ ordinal: i + 1, headSha: `head-${i + 1}` }),
			);
		}

		beforeEach(() => {
			vi.mocked(getLatestCompletedReviewRunForPullRequest).mockReset().mockResolvedValue(undefined);
		});

		it('reports the merge outcome of the latest Review run and a ledger short of the cap', async () => {
			vi.mocked(getLatestCompletedReviewRunForPullRequest).mockResolvedValue(
				makeRun({
					id: 'review-2',
					phase: 'review',
					prNumber: '262',
					reviewVerdict: 'approve',
					reviewMergeOutcome: 'retry-exhausted',
					reviewMergeMessage: 'checks still pending',
				}),
			);
			vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([
				slot({ ordinal: 1, headSha: 'head-1' }),
				slot({ ordinal: 2, headSha: 'head-2' }),
			]);

			await expect(caller.prStatus(PR)).resolves.toEqual({
				lastReviewRunId: 'review-2',
				lastReviewVerdict: 'approve',
				lastReviewedHeadSha: 'head-2',
				mergeOutcome: 'retry-exhausted',
				mergeOutcomeMessage: 'checks still pending',
				lastMergeRefusalMessage: 'checks still pending',
				waitingOnOperator: false,
				verdictCount: 2,
				verdictCap: REVIEW_VERDICT_CAP,
				supersededCount: 0,
				supersededCap: REVIEW_SUPERSEDED_CAP,
				capReached: false,
				capBound: null,
				overrideOutstanding: false,
			});
			// Keyed on the pull request's own repository, with the number as stored.
			expect(getLatestCompletedReviewRunForPullRequest).toHaveBeenCalledWith(
				'p1',
				'SmartTechBrewery/swarm',
				'262',
			);
			expect(listActiveReviewSlotsForPullRequest).toHaveBeenCalledWith(
				'p1',
				'SmartTechBrewery/swarm',
				'262',
			);
		});

		it('reports the verdict cap reached, with no grant outstanding', async () => {
			vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(cappedSlots());

			await expect(caller.prStatus(PR)).resolves.toMatchObject({
				verdictCount: REVIEW_VERDICT_CAP,
				capReached: true,
				capBound: 'verdict-cap',
				overrideOutstanding: false,
				lastReviewedHeadSha: `head-${REVIEW_VERDICT_CAP}`,
			});
		});

		it('reports an outstanding operator grant on a capped pull request', async () => {
			const slots = cappedSlots();
			slots[slots.length - 1] = {
				...slots[slots.length - 1],
				capOverrideGrantedAt: new Date('2026-11-06T09:00:00Z'),
			};
			vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

			await expect(caller.prStatus(PR)).resolves.toMatchObject({
				capReached: true,
				capBound: 'verdict-cap',
				overrideOutstanding: true,
			});
		});

		describe('a pull request the review cap stopped (issue #1447)', () => {
			const REFUSAL =
				'SWARM re-ran the failing checks moments ago; it merges this head once they pass';

			beforeEach(() => {
				vi.mocked(getLatestCompletedReviewRunForPullRequest).mockResolvedValue(
					makeRun({
						id: 'review-3',
						phase: 'review',
						prNumber: '262',
						reviewVerdict: 'approve',
						reviewMergeOutcome: 'not-eligible',
						reviewMergeMessage: REFUSAL,
					}),
				);
			});

			it('names the verdict-cap stop in place of the last refusal, and keeps the refusal', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(cappedSlots());

				await expect(caller.prStatus(PR)).resolves.toMatchObject({
					mergeOutcome: 'not-eligible',
					mergeOutcomeMessage: `Stopped by the review cap (verdict-cap: ${REVIEW_VERDICT_CAP}/${REVIEW_VERDICT_CAP} counted verdicts) — waiting on the operator (Force re-review).`,
					lastMergeRefusalMessage: REFUSAL,
					waitingOnOperator: true,
				});
			});

			it('words the superseded-bound stop as its own', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(
					Array.from({ length: REVIEW_SUPERSEDED_CAP }, (_, i) =>
						slot({ ordinal: 1, headSha: `head-${i + 1}`, superseded: true }),
					),
				);

				await expect(caller.prStatus(PR)).resolves.toMatchObject({
					capBound: 'superseded-bound',
					mergeOutcomeMessage: `Stopped by the review cap (superseded-bound: ${REVIEW_SUPERSEDED_CAP}/${REVIEW_SUPERSEDED_CAP} approvals superseded by a head change) — waiting on the operator (Force re-review).`,
					lastMergeRefusalMessage: REFUSAL,
					waitingOnOperator: true,
				});
			});

			it('keeps the stored message while an operator grant is outstanding', async () => {
				const slots = cappedSlots();
				slots[slots.length - 1] = {
					...slots[slots.length - 1],
					capOverrideGrantedAt: new Date('2026-11-06T09:00:00Z'),
				};
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(slots);

				await expect(caller.prStatus(PR)).resolves.toMatchObject({
					capReached: true,
					mergeOutcomeMessage: REFUSAL,
					lastMergeRefusalMessage: REFUSAL,
					waitingOnOperator: false,
				});
			});

			it('keeps the stored message while a Review is in flight above the last verdict', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([
					...cappedSlots(),
					slot({
						ordinal: REVIEW_VERDICT_CAP + 1,
						state: 'pending',
						headSha: 'head-next',
						dispatchActive: true,
					}),
				]);

				await expect(caller.prStatus(PR)).resolves.toMatchObject({
					capReached: true,
					mergeOutcomeMessage: REFUSAL,
					waitingOnOperator: false,
				});
			});

			it('still reports the stop when the pending slot above is a dead relic', async () => {
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([
					...cappedSlots(),
					slot({ ordinal: REVIEW_VERDICT_CAP + 1, state: 'pending', dispatchActive: false }),
				]);

				await expect(caller.prStatus(PR)).resolves.toMatchObject({ waitingOnOperator: true });
			});

			it('does not report a pull request its last Review merged as waiting', async () => {
				vi.mocked(getLatestCompletedReviewRunForPullRequest).mockResolvedValue(
					makeRun({
						id: 'review-3',
						phase: 'review',
						prNumber: '262',
						reviewVerdict: 'approve',
						reviewMergeOutcome: 'merged',
						reviewMergeMessage: 'Pull Request successfully merged',
					}),
				);
				vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue(cappedSlots());

				await expect(caller.prStatus(PR)).resolves.toMatchObject({
					capReached: true,
					mergeOutcomeMessage: 'Pull Request successfully merged',
					waitingOnOperator: false,
				});
			});
		});

		it('counts a superseded approval apart and names the replacement head as the latest', async () => {
			vi.mocked(listActiveReviewSlotsForPullRequest).mockResolvedValue([
				slot({ ordinal: 1, headSha: 'head-old', superseded: true }),
				slot({ ordinal: 1, headSha: 'head-new' }),
			]);

			await expect(caller.prStatus(PR)).resolves.toMatchObject({
				verdictCount: 1,
				supersededCount: 1,
				capReached: false,
				lastReviewedHeadSha: 'head-new',
			});
		});

		it('answers a pull request SWARM never reviewed with empty fields, not an error', async () => {
			await expect(caller.prStatus(PR)).resolves.toMatchObject({
				lastReviewRunId: null,
				lastReviewedHeadSha: null,
				mergeOutcome: null,
				verdictCount: 0,
				capReached: false,
			});
		});

		it('denies a non-member with NOT_FOUND before reading anything', async () => {
			vi.mocked(getMembership).mockResolvedValue(undefined);
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });

			await expect(ordinary.prStatus(PR)).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(getLatestCompletedReviewRunForPullRequest).not.toHaveBeenCalled();
			expect(listActiveReviewSlotsForPullRequest).not.toHaveBeenCalled();
		});
	});

	describe('stats (issue #1345)', () => {
		const SINCE = '2026-11-01T00:00:00.000Z';
		const UNTIL = '2026-11-06T00:00:00.000Z';

		beforeEach(() => {
			vi.mocked(countRunsByStatusAndPhase)
				.mockReset()
				.mockResolvedValue({
					byStatus: { completed: 4, failed: 1 },
					byPhase: { implementation: 2, review: 3 },
				});
			vi.mocked(countMergedPullRequestsByRepository)
				.mockReset()
				.mockResolvedValue({ 'SmartTechBrewery/swarm': 2 });
		});

		it('returns both tallies and the period counted', async () => {
			await expect(caller.stats({ projectId: 'p1', since: SINCE, until: UNTIL })).resolves.toEqual({
				runsByStatus: { completed: 4, failed: 1 },
				runsByPhase: { implementation: 2, review: 3 },
				mergedPrsByRepository: { 'SmartTechBrewery/swarm': 2 },
				since: SINCE,
				until: UNTIL,
			});
			const range = { since: new Date(SINCE), until: new Date(UNTIL) };
			expect(countRunsByStatusAndPhase).toHaveBeenCalledWith('p1', range);
			expect(countMergedPullRequestsByRepository).toHaveBeenCalledWith('p1', range);
		});

		it('ends the period now when `until` is omitted', async () => {
			const before = Date.now();
			const result = await caller.stats({ projectId: 'p1', since: SINCE });
			const until = Date.parse(result.until);
			expect(until).toBeGreaterThanOrEqual(before);
			expect(until).toBeLessThanOrEqual(Date.now());
		});

		it('refuses a period that ends before it starts, reading nothing', async () => {
			await expect(
				caller.stats({ projectId: 'p1', since: UNTIL, until: SINCE }),
			).rejects.toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
			expect(countRunsByStatusAndPhase).not.toHaveBeenCalled();
		});

		it('lets a contributor of the project read it', async () => {
			vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));
			const contributor = runsRouter.createCaller({ user: ORDINARY_USER });

			await expect(contributor.stats({ projectId: 'p1', since: SINCE })).resolves.toMatchObject({
				runsByStatus: { completed: 4, failed: 1 },
			});
			expect(getMembership).toHaveBeenCalledWith(ORDINARY_USER.id, 'p1');
		});

		it('denies a non-member with NOT_FOUND before counting anything', async () => {
			vi.mocked(getMembership).mockResolvedValue(undefined);
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });

			await expect(ordinary.stats({ projectId: 'p1', since: SINCE })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(countRunsByStatusAndPhase).not.toHaveBeenCalled();
			expect(countMergedPullRequestsByRepository).not.toHaveBeenCalled();
		});
	});

	describe('getLogs', () => {
		it('returns the captured stdout/stderr when getRunLogsFromDb resolves logs', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));
			const logs = { stdout: 'out', stderr: 'err' };
			vi.mocked(getRunLogsFromDb).mockResolvedValue(logs);

			const result = await caller.getLogs({ runId: 'run-1' });
			expect(result).toEqual(logs);
			expect(getRunLogsFromDb).toHaveBeenCalledWith('run-1');
		});

		it('returns null (not an error) when the run stored no logs', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));
			vi.mocked(getRunLogsFromDb).mockResolvedValue(undefined);

			const result = await caller.getLogs({ runId: 'run-1' });
			expect(result).toBeNull();
		});

		it('throws NOT_FOUND for an unknown run without reading logs', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.getLogs({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(getRunLogsFromDb).not.toHaveBeenCalled();
		});
	});

	describe('getOutput', () => {
		it('passes the cursor through and returns the incremental page', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));
			const page = {
				events: [
					{
						id: 8,
						attemptId: null,
						stream: 'stderr' as const,
						content: 'warning\n',
						emittedAt: new Date(),
					},
				],
				nextCursor: 8,
				hasMore: false,
				truncated: false,
				retentionBytes: 5_000_000,
			};
			vi.mocked(getRunOutputEvents).mockResolvedValue(page);

			await expect(caller.getOutput({ runId: 'run-1', after: 7 })).resolves.toEqual(page);
			expect(getRunOutputEvents).toHaveBeenCalledWith('run-1', 7, undefined);
		});

		it('narrows the page to one attempt when asked (issue #1400)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));
			vi.mocked(getRunOutputEvents).mockResolvedValue({
				events: [],
				nextCursor: 0,
				hasMore: false,
				truncated: false,
				retentionBytes: 5_000_000,
			});

			await caller.getOutput({ runId: 'run-1', after: 0, attemptId: ATTEMPT_2 });
			expect(getRunOutputEvents).toHaveBeenCalledWith('run-1', 0, ATTEMPT_2);
		});
	});

	// Issue #1400: the run row describes only its latest attempt, so the run page and
	// `run_get` read every attempt's own outcome and error from here.
	describe('getAttempts', () => {
		const started = new Date('2026-11-09T06:56:00Z');
		function attempt(overrides: Record<string, unknown>) {
			return {
				id: ATTEMPT_1,
				runId: 'run-1',
				seq: 1,
				dispatchId: 'dispatch-1',
				trigger: 'automatic' as const,
				requestedAt: null,
				workerId: 'worker-a',
				engine: 'codex',
				model: 'gpt-5.1-codex',
				startedAt: started,
				endedAt: new Date('2026-11-09T07:10:00Z'),
				outcome: 'deferred',
				error: 'Codex usage limit reached',
				failureDiagnosis: null,
				nextRetryAt: new Date('2026-11-09T10:50:00Z'),
				exitCode: 1,
				outputBytes: 540_000,
				outputTruncated: false,
				outputEventCount: 1200,
				...overrides,
			};
		}

		it('lists every attempt in order with its worker name, outcome and error', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			vi.mocked(listRunAttempts).mockResolvedValue({
				attempts: [
					attempt({}),
					attempt({
						id: ATTEMPT_2,
						seq: 2,
						trigger: 'reset',
						requestedAt: new Date('2026-11-09T09:08:48Z'),
						workerId: 'worker-b',
						engine: 'claude',
						model: null,
						outcome: 'failed',
						error: 'git worktree add failed: fatal: invalid reference: issue-2113',
						nextRetryAt: null,
						outputEventCount: 0,
					}),
				],
				unattributedOutputEventCount: 0,
			});
			vi.mocked(getWorkers).mockResolvedValue([
				{ id: 'worker-a', displayName: 'jacek_uc_platform' },
				{ id: 'worker-b', displayName: 'karolina_uc_platform' },
			] as never);

			const result = await caller.getAttempts({ runId: 'run-1' });

			expect(getWorkers).toHaveBeenCalledWith(['worker-a', 'worker-b']);
			expect(result.unattributedOutputEventCount).toBe(0);
			expect(result.attempts).toEqual([
				expect.objectContaining({
					seq: 1,
					trigger: 'automatic',
					workerName: 'jacek_uc_platform',
					engine: 'codex',
					outcome: 'deferred',
					error: 'Codex usage limit reached',
					outputEventCount: 1200,
				}),
				expect.objectContaining({
					seq: 2,
					trigger: 'reset',
					workerName: 'karolina_uc_platform',
					engine: 'claude',
					outcome: 'failed',
					error: 'git worktree add failed: fatal: invalid reference: issue-2113',
					outputEventCount: 0,
				}),
			]);
		});

		it('still answers with worker ids when the worker lookup fails', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1' }));
			vi.mocked(listRunAttempts).mockResolvedValue({
				attempts: [attempt({})],
				unattributedOutputEventCount: 3,
			});
			vi.mocked(getWorkers).mockRejectedValue(new Error('db down'));

			const result = await caller.getAttempts({ runId: 'run-1' });

			expect(result.attempts[0]).toMatchObject({ workerId: 'worker-a', workerName: null });
			expect(result.unattributedOutputEventCount).toBe(3);
		});

		it('throws NOT_FOUND for an unknown run without reading attempts', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.getAttempts({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(listRunAttempts).not.toHaveBeenCalled();
		});
	});

	describe('retryNow', () => {
		it('re-opens the active dispatch for an immediate attempt on a deferred run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-1',
					status: 'deferred',
					agentSessionId: 'a1b2c3d4-0000-0000-0000-000000000000',
				}),
			);
			const dispatch = makeDispatch();
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(dispatch);
			const reopened = makeDispatch({ state: 'pending', waitReason: 'manual-retry', attempt: 0 });
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(reopened);

			const result = await caller.retryNow({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'retrying' });
			expect(reopenDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({ runId: 'run-1', rateLimitRetryAttempt: 0 }),
			);
			expect(publishDispatchWakeUp).toHaveBeenCalledWith(reopened);
			// The attempt this starts is shown as the operator's (issue #1400), marked
			// before the dispatch is reopened so no worker can claim it unmarked.
			expect(recordNextAttemptTrigger).toHaveBeenCalledWith('run-1', 'retry');
			expect(vi.mocked(recordNextAttemptTrigger).mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(reopenDispatchForManualRetry).mock.invocationCallOrder[0] ?? 0,
			);
			expect(clearNextAttemptTrigger).not.toHaveBeenCalled();
			// The run row is NOT flipped here — it becomes `running` only when the
			// worker actually claims the dispatch (issue #284's false-running guard).
			expect(markRunUserTerminated).not.toHaveBeenCalled();
		});

		it('still retries when the attempt history cannot record the request (issue #1400)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());
			vi.mocked(recordNextAttemptTrigger).mockRejectedValue(new Error('db down'));

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});
			expect(reopenDispatchForManualRetry).toHaveBeenCalled();
		});

		// Issue #1075: Retry now on a run awaiting its automatic transport-loss retry
		// reopens that same dispatch, so it supersedes the scheduled retry and never
		// creates a second run — and the manual attempt gets a fresh automatic budget.
		it('supersedes a pending automatic transport-loss retry by reopening its dispatch', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
				makeDispatch({
					waitReason: 'transport-lost',
					jobPayload: { ...SCM_PAYLOAD, automaticRetryAttempt: 1 },
				}),
			);
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});

			expect(reopenDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({ runId: 'run-1', automaticRetryAttempt: 0 }),
			);
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
		});

		// Issue #1257: the same for the one automatic retry of a run that failed holding
		// preserved work — Retry now during the cool-down replaces it rather than running
		// beside it, still continues the checkpoint, and starts a fresh budget.
		it('supersedes a pending preserved-work retry by reopening its dispatch', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-1',
					status: 'checkpointed',
					workerId: 'worker-1',
					recovery: { preservedWorkerId: 'worker-1' },
				}),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
				makeDispatch({
					waitReason: 'preserved-work-retry',
					jobPayload: { ...SCM_PAYLOAD, recoveryMode: 'checkpoint', preservedWorkRetryAttempt: 1 },
				}),
			);
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});

			expect(reopenDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({
					runId: 'run-1',
					recoveryMode: 'checkpoint',
					preservedWorkRetryAttempt: 0,
				}),
			);
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
		});

		it('folds cli/model/reasoning overrides into the dispatch payload', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-1',
					status: 'deferred',
					agentSessionId: 'a1b2c3d4-0000-0000-0000-000000000000',
				}),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await caller.retryNow({
				runId: 'run-1',
				cli: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			});

			expect(reopenDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({
					cliOverride: 'antigravity',
					modelOverride: 'gemini-4-hydrogen',
					reasoningOverride: 'high',
				}),
			);
		});

		it('creates a fresh dispatch with overrides for a failed run if jobPayload is present', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: SCM_PAYLOAD }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockResolvedValue({
				dispatch: makeDispatch(),
				created: true,
			});

			const result = await caller.retryNow({
				runId: 'run-1',
				cli: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			});

			expect(result).toEqual({ runId: 'run-1', status: 'retrying' });
			expect(createAndPublishDispatch).toHaveBeenCalledWith(
				expect.objectContaining({
					projectId: 'p1',
					source: 'manual',
					waitReason: 'manual-retry',
					runId: 'run-1',
					jobPayload: expect.objectContaining({
						cliOverride: 'antigravity',
						modelOverride: 'gemini-4-hydrogen',
						reasoningOverride: 'high',
						runId: 'run-1',
						rateLimitRetryAttempt: 0,
					}),
				}),
			);
		});

		it('assigns a new session for a failed retry instead of reusing its old one', async () => {
			const mockPayload: SwarmJob = {
				...SCM_PAYLOAD,
				agentSessionId: '11111111-1111-4111-8111-111111111111',
				resumeSession: true,
			};
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: mockPayload }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockResolvedValue({
				dispatch: makeDispatch(),
				created: true,
			});

			await caller.retryNow({ runId: 'run-1' });

			const input = vi.mocked(createAndPublishDispatch).mock.calls[0][0];
			expect(input.jobPayload.agentSessionId).not.toBe('11111111-1111-4111-8111-111111111111');
			expect(input.jobPayload.resumeSession).toBeUndefined();
		});

		// Issue #592: a forced reset's payload is persisted onto the run row when a
		// worker claims it, so "Retry now" — which has no force opt-in and no
		// discard-work copy — must not replay its destructive intent.
		it("does not replay a stored 'discard' left on the row by a forced reset", async () => {
			const mockPayload: SwarmJob = { ...SCM_PAYLOAD, recoveryMode: 'discard' };
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: mockPayload }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockResolvedValue({
				dispatch: makeDispatch(),
				created: true,
			});

			await caller.retryNow({ runId: 'run-1' });

			expect(
				vi.mocked(createAndPublishDispatch).mock.calls[0][0].jobPayload.recoveryMode,
			).toBeUndefined();
		});

		it('marks a failed PM retry for dispatch without inventing a branch checkpoint', async () => {
			const mockPayload = createMockPmWebhookJob();
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: mockPayload }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockResolvedValue({
				dispatch: makeDispatch(),
				created: true,
			});

			await caller.retryNow({ runId: 'run-1' });

			const input = vi.mocked(createAndPublishDispatch).mock.calls[0][0];
			expect(input.jobPayload).toMatchObject({ runId: 'run-1', resumePmPhase: 'implementation' });
			expect(input.jobPayload.implementationBranchProvisioned).toBeUndefined();
		});

		it('rejects a failed run if jobPayload is missing', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: null }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'PRECONDITION_FAILED' }),
			);
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
		});

		it('throws NOT_FOUND for an unknown run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.retryNow({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
		});

		it('rejects a non-deferred non-failed run with PRECONDITION_FAILED (retryable-state guard)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'completed' }));

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'PRECONDITION_FAILED' }),
			);
			expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
		});

		// "Continue now" on a checkpointed run (issues #503, #504): it must reuse the
		// Tier 2 continuation mechanism rather than provision over the deliberately
		// preserved checkout, which would settle blocked.
		it('sends a checkpointed run through the checkpoint recovery mode with a fresh session', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-1',
					status: 'checkpointed',
					// A checkpointed row carries no session id by construction.
					agentSessionId: null,
					checkpoint: CHECKPOINT,
					continuationCount: 1,
				}),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			const reopened = makeDispatch({ state: 'pending', waitReason: 'manual-retry', attempt: 0 });
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(reopened);

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});

			const [, job] = vi.mocked(reopenDispatchForManualRetry).mock.calls[0];
			expect(job.recoveryMode).toBe('checkpoint');
			// A continuation never re-enters a session — it runs a brand-new one.
			expect(job.resumeSession).toBeUndefined();
			expect(job.agentSessionId).toEqual(expect.any(String));
			expect(job.rateLimitRetryAttempt).toBe(0);
		});

		it('keeps the checkpoint mode when the operator also overrides the CLI/model', async () => {
			// Unlike a session resume, a continuation is CLI-agnostic (it carries no
			// session), so an override composes with it instead of forcing a fresh start.
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'checkpointed', checkpoint: CHECKPOINT }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await caller.retryNow({ runId: 'run-1', cli: 'codex', model: 'gpt-5.1-codex' });

			const [, job] = vi.mocked(reopenDispatchForManualRetry).mock.calls[0];
			expect(job).toMatchObject({
				recoveryMode: 'checkpoint',
				cliOverride: 'codex',
				modelOverride: 'gpt-5.1-codex',
			});
		});

		it('retries even after the automatic budget was exhausted (bypasses the cap)', async () => {
			// A run can defer at a high attempt and still be manually retryable — the
			// reopen resets the counter. Guard: a deferred run always retries.
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
				makeDispatch({ attempt: 6, jobPayload: { ...SCM_PAYLOAD, rateLimitRetryAttempt: 6 } }),
			);
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toMatchObject({
				status: 'retrying',
			});
			expect(reopenDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({ rateLimitRetryAttempt: 0 }),
			);
		});

		it('reconstructs from jobPayload when a deferred run has no active dispatch (legacy orphan)', async () => {
			const mockPayload: SwarmJob = { ...SCM_PAYLOAD, resumeDelivery: true };
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'deferred', jobPayload: mockPayload }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockResolvedValue({
				dispatch: makeDispatch(),
				created: true,
			});

			const result = await caller.retryNow({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'retrying' });
			expect(createAndPublishDispatch).toHaveBeenCalledWith(
				expect.objectContaining({
					runId: 'run-1',
					jobPayload: expect.objectContaining({ resumeDelivery: true, rateLimitRetryAttempt: 0 }),
				}),
			);
		});

		it('rejects a deferred run with no active dispatch and no jobPayload', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'deferred', jobPayload: null }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'PRECONDITION_FAILED' }),
			);
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
		});

		// Issue #1017's live shape, 2026-09-16: the dispatch was claimed, the worker's
		// transport dropped mid-hand-off, the phase never started, and the run row stayed
		// `deferred` with a `next_retry_at` in the past. The claim reads `leased` for the
		// whole lease window, so "Retry now" refused it as "already retrying" — a
		// statement that was the opposite of the truth — until the lease-expiry sweep
		// reached it ~19 minutes later.
		it('takes over a leased dispatch whose lease has lapsed', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			const stale = makeDispatch({
				state: 'leased',
				waitReason: null,
				selectedWorkerId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
				workerSessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
				workerFencingToken: 7,
				leaseExpiresAt: new Date('2026-07-10T00:15:00Z'),
			});
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(stale);
			vi.mocked(classifyDispatchClaim).mockReturnValue('stale');
			const reopened = makeDispatch({ state: 'pending', waitReason: 'manual-retry', attempt: 0 });
			vi.mocked(takeOverStaleDispatchForManualRetry).mockResolvedValue(reopened);

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});
			// The take-over is conditional on the very claim columns the verdict was read
			// from, so a claim that came alive in between keeps it.
			expect(takeOverStaleDispatchForManualRetry).toHaveBeenCalledWith(
				'dispatch-1',
				expect.objectContaining({ runId: 'run-1', rateLimitRetryAttempt: 0 }),
				expect.objectContaining({
					leaseExpiresAt: stale.leaseExpiresAt,
					workerSessionId: stale.workerSessionId,
					workerFencingToken: 7,
				}),
			);
			expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
			expect(publishDispatchWakeUp).toHaveBeenCalledWith(reopened);
		});

		// Whatever the worker's transport is doing: an unexpired lease is `executing`
		// (PR #1021 review, F1 — `classifyDispatchClaim` reads the lease and nothing
		// else, pinned in `tests/unit/dispatch/claim-liveness.test.ts`), so a daemon
		// partitioned mid-phase is refused here rather than having its claim taken and
		// the phase started a second time beside the one still running.
		it('still refuses a dispatch whose lease holds, with its own message', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
				makeDispatch({
					state: 'running',
					waitReason: null,
					selectedWorkerId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
					leaseExpiresAt: new Date('2026-07-10T02:00:00Z'),
				}),
			);
			vi.mocked(classifyDispatchClaim).mockReturnValue('executing');

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({
					code: 'CONFLICT',
					message: expect.stringContaining('A worker is running this phase right now'),
				}),
			);
			// Neither write is attempted: no double-execution, and no race with a worker
			// about to report its result.
			expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
			expect(takeOverStaleDispatchForManualRetry).not.toHaveBeenCalled();
			expect(publishDispatchWakeUp).not.toHaveBeenCalled();
			// …and the refused retry takes back its attempt-history marker, so the
			// worker's automatic attempt is not credited to the operator (issue #1400).
			expect(clearNextAttemptTrigger).toHaveBeenCalledWith('run-1', 'retry', RETRY_REQUESTED_AT);
		});

		it('reports the lost race, not "a worker is running it", when the take-over CAS fails', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch({ state: 'leased' }));
			vi.mocked(classifyDispatchClaim).mockReturnValue('stale');
			vi.mocked(takeOverStaleDispatchForManualRetry).mockResolvedValue(null);

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({
					code: 'CONFLICT',
					message: expect.stringContaining('already retrying'),
				}),
			);
			expect(publishDispatchWakeUp).not.toHaveBeenCalled();
		});

		it('rejects with CONFLICT when the dispatch was claimed before the reopen landed', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(null);

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'CONFLICT' }),
			);
			expect(publishDispatchWakeUp).not.toHaveBeenCalled();
			expect(clearNextAttemptTrigger).toHaveBeenCalledWith('run-1', 'retry', RETRY_REQUESTED_AT);
		});

		it('rejects with CONFLICT when a concurrent retry already created the run’s dispatch', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ status: 'failed', jobPayload: SCM_PAYLOAD }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
			vi.mocked(createAndPublishDispatch).mockRejectedValue(
				new Error('duplicate key value violates unique constraint "uq_dispatches_active_run"'),
			);

			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'CONFLICT' }),
			);
			// The concurrent retry that won keeps its own marker; only this one's goes.
			expect(clearNextAttemptTrigger).toHaveBeenCalledWith('run-1', 'retry', RETRY_REQUESTED_AT);
		});

		it('still reports retrying when the wake-up publish fails (reconciler repairs it)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());
			vi.mocked(publishDispatchWakeUp).mockRejectedValue(new Error('redis down'));

			await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'retrying',
			});
		});

		it('clears a stale user-termination flag before re-running the row', async () => {
			// A run terminated while deferred keeps its cancellation entry; retrying
			// reuses the same run id, so the flag must be cleared or the worker would
			// instantly terminate the fresh attempt (issue #166).
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());
			vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

			await caller.retryNow({ runId: 'run-1' });

			expect(clearRunCancellation).toHaveBeenCalledWith('run-1', {
				action: 'retry',
				projectId: 'p1',
				taskId: '103',
				phase: 'implementation',
			});
		});

		// Issue #1101, live 2026-10-21: a respond-to-review run failed at delivery and kept
		// the agent's Tier 2 checkpoint, a stored `recoveryMode: 'checkpoint'` from its
		// earlier continuation, `recovery = NULL` and a bound `worker_id`. "Retry now"
		// inherited the stored mode, so the dispatch continued a checkout on a machine the
		// run never recorded, and the gate parked it on `worker-authorization` for good.
		describe('a preserved checkout whose machine is not recorded (issue #1101)', () => {
			const STORED_SESSION = 'a1b2c3d4-0000-0000-0000-000000000000';
			const unrecordedFailedRun = (overrides: Partial<RunRow> = {}) =>
				makeRun({
					id: 'run-1',
					status: 'failed',
					phase: 'respond-to-review',
					checkpoint: CHECKPOINT,
					recovery: null,
					workerId: 'worker-a',
					jobPayload: {
						...SCM_PAYLOAD,
						recoveryMode: 'checkpoint',
						agentSessionId: STORED_SESSION,
					},
					...overrides,
				});

			it('restarts a failed run instead of dispatching a continuation no worker can take', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(unrecordedFailedRun());
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(createAndPublishDispatch).mockResolvedValue({
					dispatch: makeDispatch(),
					created: true,
				});

				await expect(caller.retryNow({ runId: 'run-1' })).resolves.toEqual({
					runId: 'run-1',
					status: 'retrying',
				});

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.recoveryMode).toBeUndefined();
				expect(jobPayload.resumeSession).toBeUndefined();
				expect(jobPayload.resumeDelivery).toBeUndefined();
				expect(jobPayload.agentSessionId).toEqual(expect.any(String));
				expect(jobPayload.agentSessionId).not.toBe(STORED_SESSION);
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(false);
			});

			it('un-wedges an already-parked dispatch by reopening it as a restart', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(unrecordedFailedRun());
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
					makeDispatch({
						waitReason: 'worker-authorization',
						jobPayload: { ...SCM_PAYLOAD, recoveryMode: 'checkpoint' },
					}),
				);
				vi.mocked(reopenDispatchForManualRetry).mockResolvedValue(makeDispatch());

				await caller.retryNow({ runId: 'run-1' });

				const [, job] = vi.mocked(reopenDispatchForManualRetry).mock.calls[0];
				expect(job.recoveryMode).toBeUndefined();
				expect(jobContinuesPreservedCheckout(job)).toBe(false);
				expect(createAndPublishDispatch).not.toHaveBeenCalled();
			});

			it('refuses "Continue now" on a checkpointed run up front, pointing at Reset & restart', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({
						id: 'run-1',
						status: 'checkpointed',
						checkpoint: CHECKPOINT,
						recovery: null,
						workerId: 'worker-a',
					}),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());

				await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'PRECONDITION_FAILED',
						message: expect.stringMatching(/no record of which machine.*Reset & restart/s),
					}),
				);
				expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
				expect(createAndPublishDispatch).not.toHaveBeenCalled();
			});

			it('refuses "Resume" on a preserved failed run that recorded no machine', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					unrecordedFailedRun({
						recovery: { state: 'preserved', agentSessionId: STORED_SESSION },
						jobPayload: SCM_PAYLOAD,
					}),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);

				await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({ code: 'PRECONDITION_FAILED' }),
				);
				expect(createAndPublishDispatch).not.toHaveBeenCalled();
			});

			it.each([
				['the run records the machine', { recovery: { preservedWorkerId: 'worker-a' } }],
				['the run never bound a machine (unfederated)', { workerId: null }],
			] as const)('keeps the inherited checkpoint mode when %s', async (_label, overrides) => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					unrecordedFailedRun(overrides as Partial<RunRow>),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(createAndPublishDispatch).mockResolvedValue({
					dispatch: makeDispatch(),
					created: true,
				});

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.recoveryMode).toBe('checkpoint');
			});

			// Issue #1219: a checkpoint continuation that timed out at its continuation
			// budget keeps its pin through the failed settle, so "Retry now" continues from
			// the checkpoint on that machine rather than restarting the phase.
			it('continues a continuation-budget-exhausted run on the machine holding it (issue #1219)', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					unrecordedFailedRun({
						recovery: { preservedWorkerId: 'worker-a' },
						failureDiagnosis: {
							kind: 'continuation-budget-exhausted',
							title: 'Known condition: continuation budget exhausted',
							message: 'The run was stopped involuntarily again.',
							recovery: 'Retry now continues it once more.',
						},
					}),
				);
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(createAndPublishDispatch).mockResolvedValue({
					dispatch: makeDispatch(),
					created: true,
				});

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.recoveryMode).toBe('checkpoint');
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(true);
			});
		});
		// Issue #1197, live on run 38700e2e: an Implementation run failed after provisioning
		// its task branch locally, and "Retry now" reused the branch on another machine,
		// which failed on `invalid reference`.
		describe('a failed Implementation run that provisioned its branch (issue #1197)', () => {
			const branchRun = (overrides: Partial<RunRow> = {}) =>
				makeRun({
					id: 'run-1',
					status: 'failed',
					phase: 'implementation',
					workerId: 'worker-a',
					recovery: { preservedWorkerId: 'worker-a' },
					jobPayload: createMockPmWebhookJob({
						resumePmPhase: 'implementation',
						implementationBranchProvisioned: true,
					}),
					...overrides,
				});

			beforeEach(() => {
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(createAndPublishDispatch).mockResolvedValue({
					dispatch: makeDispatch(),
					created: true,
				});
			});

			it('keeps reusing the branch, pinned, when the run records its machine', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(branchRun());

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.implementationBranchProvisioned).toBe(true);
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(true);
			});

			it('restarts the phase when the run records no machine for the branch', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					branchRun({ recovery: null, workerId: 'worker-b' }),
				);

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.implementationBranchProvisioned).toBeUndefined();
				expect(jobPayload.resumePmPhase).toBe('implementation');
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(false);
			});
		});
		// Issue #1141: a pinned continuation whose machine lost its transport and never
		// came back settles `failed` keeping its pin, checkpoint and session, and tells
		// the operator to bring the machine back and "Retry now" — which must therefore
		// still be a pinned continuation, not the fresh start a failed run's retry is.
		describe('a failed run whose lost pinned machine was given up on (issue #1141)', () => {
			const PRESERVED_SESSION = 'b2c3d4e5-0000-0000-0000-000000000000';
			const givenUpRun = (overrides: Partial<RunRow> = {}) =>
				makeRun({
					id: 'run-1',
					status: 'failed',
					phase: 'respond-to-review',
					workerId: 'worker-a',
					agentSessionId: PRESERVED_SESSION,
					recovery: { preservedWorkerId: 'worker-a', transportLostWorkerIds: ['worker-a'] },
					jobPayload: {
						...SCM_PAYLOAD,
						resumeSession: true,
						agentSessionId: PRESERVED_SESSION,
						workerEligibilityRecheckAttempt: 288,
					},
					...overrides,
				});

			beforeEach(() => {
				vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
				vi.mocked(createAndPublishDispatch).mockResolvedValue({
					dispatch: makeDispatch(),
					created: true,
				});
			});

			it('re-enters the preserved session, pinned, with a fresh wait window', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(givenUpRun());

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.recoveryMode).toBe('resume');
				expect(jobPayload.resumeSession).toBe(true);
				expect(jobPayload.agentSessionId).toBe(PRESERVED_SESSION);
				expect(jobPayload.workerEligibilityRecheckAttempt).toBe(0);
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(true);
			});

			it('keeps a checkpoint continuation a checkpoint continuation', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					givenUpRun({
						checkpoint: CHECKPOINT,
						jobPayload: { ...SCM_PAYLOAD, recoveryMode: 'checkpoint' },
					}),
				);

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.recoveryMode).toBe('checkpoint');
				expect(jobContinuesPreservedCheckout(jobPayload)).toBe(true);
			});

			it('still starts fresh when the run no longer records the machine', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					givenUpRun({ workerId: null, recovery: null }),
				);

				await caller.retryNow({ runId: 'run-1' });

				const [{ jobPayload }] = vi.mocked(createAndPublishDispatch).mock.calls[0];
				expect(jobPayload.resumeSession).toBeUndefined();
				expect(jobPayload.agentSessionId).not.toBe(PRESERVED_SESSION);
			});
		});
	});

	describe('terminate', () => {
		it('throws NOT_FOUND for an unknown run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.terminate({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(requestRunCancellation).not.toHaveBeenCalled();
		});

		it('is a no-op returning the settled state for an already-completed run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'completed' }));

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'completed' });
			expect(requestRunCancellation).not.toHaveBeenCalled();
		});

		it('is a no-op returning the settled state for an already-failed run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'failed' });
			expect(requestRunCancellation).not.toHaveBeenCalled();
		});

		it('requests cancellation and reports terminating for a running run (worker settles the row)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'running' }));

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'terminating' });
			// The one supported termination action always records its origin (issue
			// #308) — `source: 'dashboard'`, no `actor` (tRPC has no auth context).
			expect(requestRunCancellation).toHaveBeenCalledWith(
				'run-1',
				expect.objectContaining({ source: 'dashboard', requestedAt: expect.any(String) }),
				// Issue #913: the audit line's own fields — the run, its project, task
				// and phase, and the operator action that asked.
				{ action: 'terminate', projectId: 'p1', taskId: '103', phase: 'implementation' },
			);
			expect(vi.mocked(requestRunCancellation).mock.calls[0][1]).not.toHaveProperty('actor');
			// The worker owns an in-flight run's terminal state — the mutation must not
			// write the row itself, nor cancel the (running) dispatch out from under it.
			expect(markRunUserTerminated).not.toHaveBeenCalled();
			expect(cancelDispatchForRun).not.toHaveBeenCalled();
		});

		it('cancels the canonical dispatch and fails the row for a deferred run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: null,
			});

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'failed' });
			const origin = expect.objectContaining({ source: 'dashboard' });
			expect(requestRunCancellation).toHaveBeenCalledWith(
				'run-1',
				origin,
				expect.objectContaining({ action: 'terminate' }),
			);
			// The same origin just recorded in Redis is persisted on the row too.
			expect(cancelDeferredRunInDb).toHaveBeenCalledWith('run-1', RUN_CANCELLED_MESSAGE, origin);
			// Keep the marker until an explicit retry clears it: a wake-up that
			// already claimed the dispatch honours it at run start.
			expect(clearRunCancellation).not.toHaveBeenCalled();
		});

		// The other retry-pending status settles down the same branch (issues #503, #504):
		// a checkpointed run has a waiting dispatch and no live agent, exactly like a
		// deferred one — so "Terminate" must settle it rather than report `terminating`.
		it('cancels the canonical dispatch and fails the row for a checkpointed run', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'checkpointed', checkpoint: CHECKPOINT }),
			);
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: null,
			});

			await expect(caller.terminate({ runId: 'run-1' })).resolves.toEqual({
				runId: 'run-1',
				status: 'failed',
			});
			const origin = expect.objectContaining({ source: 'dashboard' });
			expect(requestRunCancellation).toHaveBeenCalledWith(
				'run-1',
				origin,
				expect.objectContaining({ action: 'terminate' }),
			);
			expect(cancelDeferredRunInDb).toHaveBeenCalledWith('run-1', RUN_CANCELLED_MESSAGE, origin);
		});

		it('reconciles the checkout after cancelling a no-session deferred run (issue #361)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'deferred', projectId: 'p1', taskId: '103' }),
			);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: null,
			});
			vi.mocked(reconcileTerminatedWorktree).mockResolvedValue({ outcome: 'removed' });

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'failed' });
			// A deferred run never held the lease itself, so `stoppedRunHeldLease` is false.
			expect(reconcileTerminatedWorktree).toHaveBeenCalledWith(
				expect.anything(),
				'p1',
				'103',
				null,
				false,
			);
			// A removed checkout needs no follow-up recovery write.
			expect(recordRunCleanupBlocked).not.toHaveBeenCalled();
		});

		// issue #684 phase 2 — the checkout being settled belongs to the repository the run
		// acted on, whose branch settings are that entry's own, so the worktree manager is
		// built from the run's `repository` rather than the project's default entry.
		it("builds the worktree manager from the run's own repository", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({
					id: 'run-1',
					status: 'deferred',
					projectId: 'p1',
					taskId: '103',
					repository: 'SmartTechBrewery/second',
				}),
			);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: null,
			});

			await caller.terminate({ runId: 'run-1' });

			expect(getProjectByIdFromDb).toHaveBeenCalledWith('p1', 'SmartTechBrewery/second');
		});

		it('reconciles with the preserved session for a resumable deferred run (issue #361)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'deferred', projectId: 'p1', taskId: '103' }),
			);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: 'sess-def',
			});
			vi.mocked(reconcileTerminatedWorktree).mockResolvedValue({
				outcome: 'preserved',
				agentSessionId: 'sess-def',
			});

			await caller.terminate({ runId: 'run-1' });

			expect(reconcileTerminatedWorktree).toHaveBeenCalledWith(
				expect.anything(),
				'p1',
				'103',
				'sess-def',
				false,
			);
			expect(recordRunCleanupBlocked).not.toHaveBeenCalled();
		});

		it('records a blocked recovery reason when the deferred checkout cannot be removed (issue #361)', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'deferred', projectId: 'p1', taskId: '103' }),
			);
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: true,
				dispatch: { id: 'disp-1', wakeSeq: 2 },
				preservedSession: null,
			});
			vi.mocked(reconcileTerminatedWorktree).mockResolvedValue({
				outcome: 'blocked',
				blockedReason: 'live-leased',
			});

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'failed' });
			// The narrow recovery write records the reason without reopening the dispatch.
			expect(recordRunCleanupBlocked).toHaveBeenCalledWith('run-1', 'live-leased');
		});

		it('never reconciles the checkout while a deferred run may still be active (issue #361)', async () => {
			// The atomic cancel lost the race to a worker pickup: leave any cleanup to
			// the running-run path rather than touching a possibly-live checkout.
			vi.mocked(getRunByIdFromDb)
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'deferred' }))
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'running' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: false,
				dispatch: null,
				preservedSession: null,
			});

			await caller.terminate({ runId: 'run-1' });

			expect(reconcileTerminatedWorktree).not.toHaveBeenCalled();
		});

		it('falls back to the worker path when a deferred run was picked up concurrently', async () => {
			// The conditional deferred→failed loses the race (returns false): the row is
			// now running. Re-read shows running → report terminating; the flag we set
			// drives the worker to terminate it.
			vi.mocked(getRunByIdFromDb)
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'deferred' }))
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'running' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: false,
				dispatch: null,
				preservedSession: null,
			});

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'terminating' });
			expect(requestRunCancellation).toHaveBeenCalledWith(
				'run-1',
				expect.objectContaining({ source: 'dashboard' }),
				expect.objectContaining({ action: 'terminate' }),
			);
			expect(clearRunCancellation).not.toHaveBeenCalled();
		});

		it('returns the settled state when a deferred run settled during termination', async () => {
			// The conditional lost the race and the re-read shows the run already
			// terminal (a concurrent pickup completed it) — report that, don't error.
			vi.mocked(getRunByIdFromDb)
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'deferred' }))
				.mockResolvedValueOnce(makeRun({ id: 'run-1', status: 'completed' }));
			vi.mocked(cancelDeferredRunInDb).mockResolvedValue({
				success: false,
				dispatch: null,
				preservedSession: null,
			});

			const result = await caller.terminate({ runId: 'run-1' });

			expect(result).toEqual({ runId: 'run-1', status: 'completed' });
		});
	});

	describe('reset', () => {
		const RESET_RESULT = {
			outcome: 'restarted' as const,
			runId: 'run-1',
			agentStop: 'not-running' as const,
			dispatch: 'cancelled' as const,
			cancellationCleared: true,
			worktree: { outcome: 'removed' as const },
			worktreeError: null,
			recoveryCleared: true,
			abandonedPreservedWorkerId: null,
			abandonedCheckout: 'none' as const,
			abandonedCheckoutError: null,
			dispatchId: 'dispatch-2',
		};

		it('delegates to the reset service and returns its report verbatim', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			vi.mocked(resetRun).mockResolvedValue(RESET_RESULT);

			await expect(caller.reset({ runId: 'run-1' })).resolves.toEqual(RESET_RESULT);
			// Issue #744: the run id is the whole input — there is no flag to thread.
			expect(resetRun).toHaveBeenCalledWith('run-1');
		});

		it('resets a running run, which the service no longer refuses', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'running' }));
			vi.mocked(resetRun).mockResolvedValue(RESET_RESULT);

			await expect(caller.reset({ runId: 'run-1' })).resolves.toEqual(RESET_RESULT);
			expect(resetRun).toHaveBeenCalledWith('run-1');
		});

		it("returns the service's terminal settlement as a result, not an error", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			const terminated = {
				outcome: 'terminated' as const,
				runId: 'run-1',
				agentStop: 'not-running' as const,
				dispatch: 'cancelled' as const,
				cancellationCleared: true,
				worktree: null,
				worktreeError: null,
				recoveryCleared: true,
				abandonedPreservedWorkerId: null,
				abandonedCheckout: 'none' as const,
				abandonedCheckoutError: null,
				reason: 'Reset could not restart run "run-1": its project "p1" no longer exists.',
			};
			vi.mocked(resetRun).mockResolvedValue(terminated);

			await expect(caller.reset({ runId: 'run-1' })).resolves.toEqual(terminated);
		});

		it('throws NOT_FOUND for an unknown run without calling the service', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.reset({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND', message: 'Run with ID "missing" not found' }),
			);
			expect(resetRun).not.toHaveBeenCalled();
		});

		// Only two refusals survive issue #744; every other state is an outcome.
		it.each([
			['run-not-found', 'NOT_FOUND'],
			['already-resetting', 'CONFLICT'],
		] as const)('maps the %s refusal to %s, keeping its message', async (reason, code) => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			vi.mocked(resetRun).mockRejectedValue(new RunResetError(reason, `refused: ${reason}`));

			await expect(caller.reset({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code, message: `refused: ${reason}` }),
			);
		});

		it('surfaces an unexpected service failure as INTERNAL_SERVER_ERROR', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			vi.mocked(resetRun).mockRejectedValue(new Error('redis unavailable'));

			await expect(caller.reset({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
			);
		});
	});

	// Issue #1346 — the dry run of the MCP `run_reset` / `dispatch_redispatch_now` tools.
	describe('previewAction', () => {
		const PROJECT = createMockProjectConfig({ id: 'p1' });

		beforeEach(() => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(PROJECT);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(undefined);
		});

		/** No mutation may be reached from a preview. */
		function expectNothingWritten() {
			expect(resetRun).not.toHaveBeenCalled();
			expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
			expect(takeOverStaleDispatchForManualRetry).not.toHaveBeenCalled();
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
			expect(publishDispatchWakeUp).not.toHaveBeenCalled();
			expect(clearRunCancellation).not.toHaveBeenCalled();
			expect(requestRunCancellation).not.toHaveBeenCalled();
		}

		it('describes the reset of a running run with a claimed dispatch, writing nothing', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'running', jobPayload: SCM_PAYLOAD }),
			);
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch({ state: 'running' }));
			vi.mocked(classifyDispatchClaim).mockReturnValue('executing');

			const preview = await caller.previewAction({ runId: 'run-1', action: 'reset' });

			expect(preview).toMatchObject({
				action: 'reset',
				run: { id: 'run-1', projectId: 'p1', status: 'running' },
				activeDispatch: { id: 'dispatch-1', state: 'running', claim: 'executing' },
				wouldRefuse: null,
				expectedOutcome: 'restarted',
			});
			expect(preview.intendedChanges[0]).toMatch(/Stop the run’s live agent/);
			expect(preview.intendedChanges[1]).toMatch(/Cancel its active dispatch dispatch-1/);
			expectNothingWritten();
		});

		it('says a reset of a run with no payload would settle it failed', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: null }),
			);

			const preview = await caller.previewAction({ runId: 'run-1', action: 'reset' });

			expect(preview.expectedOutcome).toBe('terminated');
			expect(preview.intendedChanges.at(-1)).toMatch(/no job payload/);
		});

		it('reports a maintenance run as the refusal the real call gives', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', kind: 'worker-update', repository: null, taskId: null }),
			);

			const preview = await caller.previewAction({ runId: 'run-1', action: 'reset' });

			expect(preview.wouldRefuse).toMatchObject({ code: 'PRECONDITION_FAILED' });
			expect(preview.wouldRefuse?.message).toMatch(/machine maintenance/);
			expect(preview.expectedOutcome).toBeNull();
		});

		it("reports retryNow's own status refusal, verbatim", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'completed' }));

			const preview = await caller.previewAction({ runId: 'run-1', action: 'retryNow' });

			expect(preview.wouldRefuse).toEqual({
				code: 'PRECONDITION_FAILED',
				message:
					'Only a deferred, checkpointed, or failed run can be retried; run "run-1" is completed.',
			});
			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining(preview.wouldRefuse),
			);
		});

		it('describes re-opening a waiting dispatch, writing nothing', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch());

			const preview = await caller.previewAction({ runId: 'run-1', action: 'retryNow' });

			expect(preview).toMatchObject({
				wouldRefuse: null,
				expectedOutcome: 'retrying',
				activeDispatch: { id: 'dispatch-1', state: 'retry-scheduled', claim: 'waiting' },
			});
			expect(preview.intendedChanges[0]).toBe(
				'Re-open dispatch dispatch-1 (retry-scheduled) for an immediate attempt.',
			);
			expectNothingWritten();
		});

		it('refuses retryNow for a dispatch a worker is executing', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(makeDispatch({ state: 'running' }));
			vi.mocked(classifyDispatchClaim).mockReturnValue('executing');

			const preview = await caller.previewAction({ runId: 'run-1', action: 'retryNow' });

			expect(preview.wouldRefuse).toMatchObject({ code: 'CONFLICT' });
		});

		it("reports retryNow's stale-dispatch-payload refusal, verbatim", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'deferred' }));
			vi.mocked(getActiveDispatchByRunId).mockResolvedValue(
				makeDispatch({ jobPayload: { type: 'not-a-job' } as unknown as DispatchRow['jobPayload'] }),
			);

			const preview = await caller.previewAction({ runId: 'run-1', action: 'retryNow' });

			expect(preview.wouldRefuse).toEqual({
				code: 'PRECONDITION_FAILED',
				message: 'Cannot retry run "run-1" — its dispatch payload no longer validates.',
			});
			expect(preview.expectedOutcome).toBeNull();
			expectNothingWritten();
			await expect(caller.retryNow({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining(preview.wouldRefuse),
			);
		});

		it('refuses retryNow for a run with neither a dispatch nor a payload', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: null }),
			);

			const preview = await caller.previewAction({ runId: 'run-1', action: 'retryNow' });

			expect(preview.wouldRefuse).toEqual({
				code: 'PRECONDITION_FAILED',
				message: 'Cannot retry run "run-1" — it was created without a job payload.',
			});
		});

		// Authorized exactly as the mutations it describes, not as the read it resembles.
		it.each([
			['contributor', 'FORBIDDEN'],
			[undefined, 'NOT_FOUND'],
		] as const)('refuses a %s caller with %s, reading no dispatch', async (role, code) => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', status: 'failed' }));
			vi.mocked(getMembership).mockResolvedValue(role ? membershipFor(role) : undefined);

			await expect(
				ordinary.previewAction({ runId: 'run-1', action: 'reset' }),
			).rejects.toThrowError(expect.objectContaining({ code }));
			expect(getActiveDispatchByRunId).not.toHaveBeenCalled();
		});

		it('answers a project member', async () => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', status: 'failed', jobPayload: SCM_PAYLOAD }),
			);
			vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));

			await expect(
				ordinary.previewAction({ runId: 'run-1', action: 'retryNow' }),
			).resolves.toMatchObject({ wouldRefuse: null });
		});
	});

	// Issue #1347 — the MCP `dependency_waits_wake` tool and its dry run.
	describe('wakeDependencyWaits / previewDependencyWake', () => {
		const WAIT = makeDispatch({
			id: 'dispatch-7',
			taskId: '17',
			waitReason: 'dependency',
			attempt: 3,
			availableAt: new Date('2026-07-10T00:35:00Z'),
			runId: null,
		});
		const SUMMARY = {
			dispatchId: 'dispatch-7',
			phase: 'implementation',
			repository: null,
			taskId: '17',
			prNumber: null,
			runId: null,
			attempt: 3,
			availableAt: '2026-07-10T00:35:00.000Z',
		};

		beforeEach(() => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(listDependencyWaits).mockReset().mockResolvedValue([WAIT]);
			vi.mocked(promoteDependencyWaits).mockReset().mockResolvedValue([WAIT]);
		});

		it('wakes the waits with the operator cause and reports which', async () => {
			await expect(caller.wakeDependencyWaits({ projectId: 'p1' })).resolves.toEqual({
				projectId: 'p1',
				woken: 1,
				dispatches: [SUMMARY],
			});
			expect(promoteDependencyWaits).toHaveBeenCalledExactlyOnceWith('p1', 'operator');
		});

		it('previews the waits it would wake, waking none', async () => {
			await expect(caller.previewDependencyWake({ projectId: 'p1' })).resolves.toEqual([SUMMARY]);
			expect(listDependencyWaits).toHaveBeenCalledExactlyOnceWith('p1');
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it('reports an unknown project as not found', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.wakeDependencyWaits({ projectId: 'nope' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it.each([
			['contributor', 'FORBIDDEN'],
			[undefined, 'NOT_FOUND'],
		] as const)('refuses a %s caller with %s, touching no wait', async (role, code) => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(role ? membershipFor(role) : undefined);

			await expect(ordinary.wakeDependencyWaits({ projectId: 'p1' })).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			await expect(ordinary.previewDependencyWake({ projectId: 'p1' })).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
			expect(listDependencyWaits).not.toHaveBeenCalled();
		});

		it('wakes for a project member', async () => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));

			await expect(ordinary.wakeDependencyWaits({ projectId: 'p1' })).resolves.toMatchObject({
				woken: 1,
			});
		});
	});

	// Issue #511 — the recovery action for a Review run the verdict cap stopped.
	describe('forceReReview', () => {
		const FORCE_RESULT = {
			runId: 'run-1',
			prNumber: '508',
			continuation: 'respond-to-review' as const,
			headSha: 'cafebabe',
			capOverride: 'granted' as const,
			dispatch: 'scheduled' as const,
			dispatchId: 'dispatch-9',
		};

		const cappedReviewRun = () =>
			makeRun({
				id: 'run-1',
				status: 'completed',
				phase: 'review',
				prNumber: '508',
				reviewVerdict: 'request-changes',
				reviewAutomationOutcome: 'manual-intervention-required',
			});

		it('delegates to the force service and returns its report verbatim', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(cappedReviewRun());
			vi.mocked(forceReReview).mockResolvedValue(FORCE_RESULT);

			await expect(caller.forceReReview({ runId: 'run-1' })).resolves.toEqual(FORCE_RESULT);
			expect(forceReReview).toHaveBeenCalledWith('run-1');
		});

		it('reports an already-scheduled cycle as a success rather than an error', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(cappedReviewRun());
			vi.mocked(forceReReview).mockResolvedValue({
				...FORCE_RESULT,
				capOverride: 'already-granted',
				dispatch: 'already-scheduled',
			});

			await expect(caller.forceReReview({ runId: 'run-1' })).resolves.toMatchObject({
				dispatch: 'already-scheduled',
			});
		});

		it('throws NOT_FOUND for an unknown run without calling the service', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.forceReReview({ runId: 'missing' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND', message: 'Run with ID "missing" not found' }),
			);
			expect(forceReReview).not.toHaveBeenCalled();
		});

		// The approving run issue #1040's branch recovers — the procedure authorizes and
		// maps for it exactly as for the `request-changes` shape, and the service decides
		// which continuation applies.
		const capSpentApprovalRun = () =>
			makeRun({
				id: 'run-1',
				status: 'completed',
				phase: 'review',
				prNumber: '508',
				reviewVerdict: 'approve',
				reviewMergeOutcome: 'not-eligible',
			});

		it('returns the review continuation verbatim for a cap-spent approval', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(capSpentApprovalRun());
			const reviewResult = {
				...FORCE_RESULT,
				continuation: 'review' as const,
				reviewHeadSha: 'deadbeef',
			};
			vi.mocked(forceReReview).mockResolvedValue(reviewResult);

			await expect(caller.forceReReview({ runId: 'run-1' })).resolves.toEqual(reviewResult);
			expect(forceReReview).toHaveBeenCalledWith('run-1');
		});

		it.each([
			['run-not-found', 'NOT_FOUND'],
			['project-not-found', 'PRECONDITION_FAILED'],
			['respond-to-review-disabled', 'PRECONDITION_FAILED'],
			['not-capped', 'PRECONDITION_FAILED'],
			['missing-coordinates', 'PRECONDITION_FAILED'],
			['missing-review-record', 'PRECONDITION_FAILED'],
			// Issue #1040's three.
			['review-disabled', 'PRECONDITION_FAILED'],
			['head-unchanged', 'PRECONDITION_FAILED'],
			['pull-request-closed', 'PRECONDITION_FAILED'],
		] as const)('maps the %s refusal to %s, keeping its message', async (reason, code) => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(cappedReviewRun());
			vi.mocked(forceReReview).mockRejectedValue(
				new ForceReReviewError(reason, `refused: ${reason}`),
			);

			await expect(caller.forceReReview({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code, message: `refused: ${reason}` }),
			);
		});

		it('surfaces an unexpected service failure as INTERNAL_SERVER_ERROR', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(cappedReviewRun());
			vi.mocked(forceReReview).mockRejectedValue(new Error('queue unavailable'));

			await expect(caller.forceReReview({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
			);
		});
	});

	// Issue #1348 — the dry run of the operator MCP server's `pr_force_re_review`.
	describe('previewForceReReview', () => {
		const approvalRun = () =>
			makeRun({
				id: 'run-1',
				status: 'completed',
				phase: 'review',
				prNumber: '508',
				reviewOrdinal: 1,
				reviewVerdict: 'approve',
				reviewMergeOutcome: 'not-eligible',
			});
		const VERDICT = {
			continuation: 'review' as const,
			prNumber: '508',
			reviewedHeadSha: 'cafebabe',
			currentHeadSha: 'cafebabe',
			pullRequestState: 'open' as const,
			headMoved: false,
			refusal: {
				reason: 'head-unchanged' as const,
				message: 'Cannot force a review for run "run-1" — PR #508 is still at cafebabe.',
			},
		};

		it("reports the cap state, the head and the service's refusal as the real call's code", async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(approvalRun());
			vi.mocked(previewForceReReview).mockResolvedValue(VERDICT);

			const preview = await caller.previewForceReReview({ runId: 'run-1' });

			expect(preview).toMatchObject({
				run: { id: 'run-1', projectId: 'p1', phase: 'review', reviewVerdict: 'approve' },
				continuation: 'review',
				reviewedHeadSha: 'cafebabe',
				currentHeadSha: 'cafebabe',
				headMoved: false,
				wouldRefuse: { code: 'PRECONDITION_FAILED', message: VERDICT.refusal.message },
				intendedChanges: [],
			});
			expect(preview).toHaveProperty('reviewCapStop');
			expect(preview).toHaveProperty('reviewCapSpent');
			expect(preview).not.toHaveProperty('refusal');
			expect(previewForceReReview).toHaveBeenCalledWith('run-1');
			expect(forceReReview).not.toHaveBeenCalled();
		});

		it('lists the grant and the dispatch when nothing refuses', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(approvalRun());
			vi.mocked(previewForceReReview).mockResolvedValue({
				...VERDICT,
				currentHeadSha: 'deadbeef',
				headMoved: true,
				refusal: null,
			});

			const preview = await caller.previewForceReReview({ runId: 'run-1' });

			expect(preview.wouldRefuse).toBeNull();
			expect(preview.intendedChanges[0]).toMatch(/^Grant PR #508 one review past the review cap/);
			expect(preview.intendedChanges[1]).toMatch(/one Review of PR #508's current head deadbeef/);
		});

		it('reports a maintenance run as the refusal the real call gives, asking no service', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(
				makeRun({ id: 'run-1', kind: 'worker-update', repository: null, taskId: null }),
			);

			const preview = await caller.previewForceReReview({ runId: 'run-1' });

			expect(preview.wouldRefuse?.message).toMatch(/machine maintenance/);
			expect(previewForceReReview).not.toHaveBeenCalled();
		});

		it('surfaces a service failure as INTERNAL_SERVER_ERROR', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(approvalRun());
			vi.mocked(previewForceReReview).mockRejectedValue(new Error('provider down'));

			await expect(caller.previewForceReReview({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
			);
		});

		it.each([
			['contributor', 'FORBIDDEN'],
			[undefined, 'NOT_FOUND'],
		] as const)('refuses a %s caller with %s, asking no service', async (role, code) => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getRunByIdFromDb).mockResolvedValue(approvalRun());
			vi.mocked(getMembership).mockResolvedValue(role ? membershipFor(role) : undefined);

			await expect(ordinary.previewForceReReview({ runId: 'run-1' })).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			expect(previewForceReReview).not.toHaveBeenCalled();
			expect(listActiveReviewSlotsForPullRequest).not.toHaveBeenCalled();
		});
	});

	// Issue #1348 — the conflict check a merged sibling's fan-out would have scheduled.
	describe('recheckMergeability and previewMergeabilityRecheck', () => {
		const REPO = 'SmartTechBrewery/swarm';
		const INPUT = { projectId: 'p1', repository: REPO, prNumber: 42 };
		const getPullRequest = vi.fn();
		const pullRequest = (overrides: Record<string, unknown> = {}) => ({
			number: 42,
			headBranch: 'issue-42',
			headSha: 'abc123',
			baseBranch: 'develop',
			baseSha: 'base',
			mergeable: false,
			authorLogin: 'someone',
			state: 'open',
			...overrides,
		});

		beforeEach(() => {
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({ id: 'p1' }),
			);
			getPullRequest.mockReset().mockResolvedValue(pullRequest());
			vi.mocked(requireProjectSCMProvider).mockReturnValue({
				type: 'github',
				getPullRequest,
			} as unknown as ReturnType<typeof requireProjectSCMProvider>);
			vi.mocked(scheduleCoalescedDispatch).mockResolvedValue(undefined);
		});

		const EXPECTED_JOB = buildConflictCheckJob({
			providerId: 'github',
			projectId: 'p1',
			repo: REPO,
			prNumber: '42',
			baseBranch: 'develop',
		});
		const EXPECTED_KEY = conflictCheckCoalesceKey(REPO, '42', 'develop');

		it("schedules exactly one fan-out conflict check under its coalesce key, on the PR's own base", async () => {
			const result = await caller.recheckMergeability(INPUT);

			expect(scheduleCoalescedDispatch).toHaveBeenCalledTimes(1);
			expect(scheduleCoalescedDispatch).toHaveBeenCalledWith(EXPECTED_JOB, EXPECTED_KEY, 0, null);
			expect(EXPECTED_KEY).toBe(`resolve-conflicts:${REPO}:42:develop`);
			expect(result).toEqual({
				projectId: 'p1',
				repository: REPO,
				prNumber: 42,
				baseBranch: 'develop',
				coalesceKey: EXPECTED_KEY,
				scheduled: true,
			});
			expect(getPullRequest).toHaveBeenCalledWith(expect.objectContaining({ repo: REPO }), 42);
		});

		it('previews the job and the live mergeability, scheduling nothing', async () => {
			const plan = await caller.previewMergeabilityRecheck(INPUT);

			expect(plan).toMatchObject({
				pullRequest: { state: 'open', mergeable: false, baseBranch: 'develop', headSha: 'abc123' },
				coalesceKey: EXPECTED_KEY,
				job: EXPECTED_JOB,
				wouldRefuse: null,
			});
			expect(plan.intendedChanges).toHaveLength(2);
			expect(scheduleCoalescedDispatch).not.toHaveBeenCalled();
		});

		it('refuses a closed pull request, in the preview and the real call alike', async () => {
			getPullRequest.mockResolvedValue(pullRequest({ state: 'closed' }));

			const plan = await caller.previewMergeabilityRecheck(INPUT);
			expect(plan.wouldRefuse).toMatchObject({ code: 'PRECONDITION_FAILED' });
			await expect(caller.recheckMergeability(INPUT)).rejects.toThrowError(
				expect.objectContaining(plan.wouldRefuse),
			);
			expect(scheduleCoalescedDispatch).not.toHaveBeenCalled();
		});

		it('reads a repository the project does not own as not found, asking no provider', async () => {
			await expect(
				caller.recheckMergeability({ ...INPUT, repository: 'acme/elsewhere' }),
			).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
			expect(getPullRequest).not.toHaveBeenCalled();
			expect(scheduleCoalescedDispatch).not.toHaveBeenCalled();
		});

		it('fails, scheduling nothing, when the provider read fails', async () => {
			getPullRequest.mockRejectedValue(new Error('rate limited'));

			await expect(caller.recheckMergeability(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
			);
			expect(scheduleCoalescedDispatch).not.toHaveBeenCalled();
		});

		it.each([
			['contributor', 'FORBIDDEN'],
			[undefined, 'NOT_FOUND'],
		] as const)('refuses a %s caller with %s before any read', async (role, code) => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(role ? membershipFor(role) : undefined);

			await expect(ordinary.recheckMergeability(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			await expect(ordinary.previewMergeabilityRecheck(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			expect(findProjectRecordByIdFromDb).not.toHaveBeenCalled();
			expect(scheduleCoalescedDispatch).not.toHaveBeenCalled();
		});

		it('schedules for a project member', async () => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));

			await expect(ordinary.recheckMergeability(INPUT)).resolves.toMatchObject({
				scheduled: true,
			});
			expect(scheduleCoalescedDispatch).toHaveBeenCalledTimes(1);
		});
	});

	// Issue #1441 — the live state of a pull request, from the project's own provider.
	describe('prLiveState (issue #1441)', () => {
		const REPO = 'SmartTechBrewery/swarm';
		const INPUT = { projectId: 'p1', repository: REPO, prNumber: 2219 };
		const getPullRequest = vi.fn();
		const pullRequest = (overrides: Record<string, unknown> = {}) => ({
			number: 2219,
			headBranch: 'issue-2219',
			headSha: 'abc123',
			baseBranch: 'main',
			baseSha: 'base',
			mergeable: null,
			authorLogin: 'someone',
			state: 'open',
			merged: false,
			...overrides,
		});

		beforeEach(() => {
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({ id: 'p1' }),
			);
			getPullRequest.mockReset().mockResolvedValue(pullRequest());
			vi.mocked(requireProjectSCMProvider).mockReturnValue({
				type: 'github',
				getPullRequest,
			} as unknown as ReturnType<typeof requireProjectSCMProvider>);
		});

		it('reports a merged pull request as merged, with its head', async () => {
			getPullRequest.mockResolvedValue(pullRequest({ state: 'closed', merged: true }));

			await expect(caller.prLiveState(INPUT)).resolves.toEqual({
				projectId: 'p1',
				repository: REPO,
				prNumber: 2219,
				state: 'merged',
				headSha: 'abc123',
				headBranch: 'issue-2219',
				baseBranch: 'main',
			});
			expect(getPullRequest).toHaveBeenCalledWith(expect.objectContaining({ repo: REPO }), 2219);
		});

		it('reports a pull request closed without merging as closed', async () => {
			getPullRequest.mockResolvedValue(pullRequest({ state: 'closed', merged: false }));

			await expect(caller.prLiveState(INPUT)).resolves.toMatchObject({ state: 'closed' });
		});

		it('reports an open pull request as open', async () => {
			await expect(caller.prLiveState(INPUT)).resolves.toMatchObject({
				state: 'open',
				headSha: 'abc123',
			});
		});

		it('reads a repository the project does not own as not found, asking no provider', async () => {
			await expect(
				caller.prLiveState({ ...INPUT, repository: 'acme/elsewhere' }),
			).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
			expect(getPullRequest).not.toHaveBeenCalled();
		});

		it('fails when the provider read fails', async () => {
			getPullRequest.mockRejectedValue(new Error('rate limited'));

			await expect(caller.prLiveState(INPUT)).rejects.toThrowError(
				expect.objectContaining({
					code: 'INTERNAL_SERVER_ERROR',
					message: expect.stringContaining('rate limited'),
				}),
			);
		});

		it('hides the project from a non-member before any read, and serves a contributor', async () => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(undefined);
			await expect(ordinary.prLiveState(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(findProjectRecordByIdFromDb).not.toHaveBeenCalled();

			vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));
			await expect(ordinary.prLiveState(INPUT)).resolves.toMatchObject({ state: 'open' });
		});
	});

	// Issue #1351 — closing the work item behind a merged pull request.
	describe('closeMergedWorkItem and previewCloseMergedWorkItem', () => {
		const REPO = 'SmartTechBrewery/swarm';
		const INPUT = { projectId: 'p1', repository: REPO, prNumber: 42 };
		const getPullRequest = vi.fn();
		const findWorkItemForArtifact = vi.fn();
		const closeWorkItem = vi.fn();
		const moveWorkItem = vi.fn();
		const pullRequest = (overrides: Record<string, unknown> = {}) => ({
			number: 42,
			headBranch: 'issue-17',
			headSha: 'abc123',
			baseBranch: 'main',
			baseSha: 'base',
			mergeable: null,
			authorLogin: 'someone',
			state: 'closed',
			merged: true,
			...overrides,
		});
		const card = (overrides: Record<string, unknown> = {}) =>
			createMockWorkItem({
				id: 'card-17',
				title: 'Ship it',
				status: 'In review',
				statusKey: 'inReview',
				...overrides,
			});

		beforeEach(() => {
			vi.mocked(findProjectRecordByIdFromDb).mockResolvedValue(
				createMockProjectRecord({ id: 'p1' }),
			);
			vi.mocked(getLatestCompletedReviewRunForPullRequest).mockReset().mockResolvedValue(undefined);
			getPullRequest.mockReset().mockResolvedValue(pullRequest());
			findWorkItemForArtifact
				.mockReset()
				.mockImplementation(async (artifact: { kind: string }) =>
					artifact.kind === 'issue' ? card() : undefined,
				);
			closeWorkItem.mockReset().mockResolvedValue(undefined);
			moveWorkItem.mockReset().mockResolvedValue(undefined);
			vi.mocked(requireProjectSCMProvider).mockReturnValue({
				type: 'github',
				getPullRequest,
			} as unknown as ReturnType<typeof requireProjectSCMProvider>);
			vi.mocked(requireProjectPMProvider).mockReturnValue({
				type: 'github-projects',
				findWorkItemForArtifact,
				closeWorkItem,
				moveWorkItem,
			} as unknown as ReturnType<typeof requireProjectPMProvider>);
			vi.mocked(promoteDependencyWaits)
				.mockReset()
				.mockResolvedValue([
					{ id: 'dispatch-1' } as Awaited<ReturnType<typeof promoteDependencyWaits>>[number],
				]);
		});

		it('closes the open work item, moves it to done, and wakes the dependency waits', async () => {
			const result = await caller.closeMergedWorkItem(INPUT);

			expect(closeWorkItem).toHaveBeenCalledWith('card-17');
			expect(moveWorkItem).toHaveBeenCalledWith('card-17', 'done');
			expect(promoteDependencyWaits).toHaveBeenCalledWith('p1', 'operator');
			expect(result).toMatchObject({
				projectId: 'p1',
				repository: REPO,
				prNumber: 42,
				workItem: { id: 'card-17', resolvedVia: 'task-issue' },
				closed: true,
				woken: 1,
				wokenDispatchIds: ['dispatch-1'],
			});
			expect(getPullRequest).toHaveBeenCalledWith(expect.objectContaining({ repo: REPO }), 42);
		});

		it('previews the work item and its current status, changing nothing', async () => {
			const preview = await caller.previewCloseMergedWorkItem(INPUT);

			expect(preview).toMatchObject({
				pullRequest: { state: 'closed', merged: true },
				workItem: { id: 'card-17', status: 'In review', statusKey: 'inReview' },
				wouldRefuse: null,
			});
			expect(preview.intendedChanges).toHaveLength(3);
			expect(closeWorkItem).not.toHaveBeenCalled();
			expect(moveWorkItem).not.toHaveBeenCalled();
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it.each([
			['an open pull request', { state: 'open', merged: false }],
			['a pull request closed without merging', { state: 'closed', merged: false }],
		])('refuses %s, in the preview and the real call alike', async (_label, prState) => {
			getPullRequest.mockResolvedValue(pullRequest(prState));

			const preview = await caller.previewCloseMergedWorkItem(INPUT);
			expect(preview.wouldRefuse).toMatchObject({ code: 'PRECONDITION_FAILED' });
			await expect(caller.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining(preview.wouldRefuse),
			);
			expect(closeWorkItem).not.toHaveBeenCalled();
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it('refuses a work item that is already done', async () => {
			findWorkItemForArtifact.mockResolvedValue(card({ status: 'Done', statusKey: 'done' }));

			await expect(caller.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({
					code: 'PRECONDITION_FAILED',
					message: expect.stringMatching(/already done/),
				}),
			);
			expect(closeWorkItem).not.toHaveBeenCalled();
			expect(moveWorkItem).not.toHaveBeenCalled();
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it('refuses a merged pull request no work item backs as not found', async () => {
			findWorkItemForArtifact.mockResolvedValue(undefined);

			await expect(caller.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(closeWorkItem).not.toHaveBeenCalled();
		});

		it('reads a repository the project does not own as not found, asking no provider', async () => {
			await expect(
				caller.closeMergedWorkItem({ ...INPUT, repository: 'acme/elsewhere' }),
			).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
			expect(getPullRequest).not.toHaveBeenCalled();
			expect(closeWorkItem).not.toHaveBeenCalled();
		});

		it('fails, closing nothing, when the provider read fails', async () => {
			getPullRequest.mockRejectedValue(new Error('rate limited'));

			await expect(caller.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code: 'INTERNAL_SERVER_ERROR' }),
			);
			expect(closeWorkItem).not.toHaveBeenCalled();
		});

		it('reports a failed board write as an internal failure', async () => {
			closeWorkItem.mockRejectedValue(new Error('board refused'));

			await expect(caller.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({
					code: 'INTERNAL_SERVER_ERROR',
					message: expect.stringMatching(/board refused/),
				}),
			);
			expect(promoteDependencyWaits).not.toHaveBeenCalled();
		});

		it.each([
			['contributor', 'FORBIDDEN'],
			[undefined, 'NOT_FOUND'],
		] as const)('refuses a %s caller with %s before any read', async (role, code) => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(findProjectRecordByIdFromDb).mockClear();
			vi.mocked(getMembership).mockResolvedValue(role ? membershipFor(role) : undefined);

			await expect(ordinary.closeMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			await expect(ordinary.previewCloseMergedWorkItem(INPUT)).rejects.toThrowError(
				expect.objectContaining({ code }),
			);
			expect(findProjectRecordByIdFromDb).not.toHaveBeenCalled();
			expect(closeWorkItem).not.toHaveBeenCalled();
		});

		it('closes for a project member', async () => {
			const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });
			vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));

			await expect(ordinary.closeMergedWorkItem(INPUT)).resolves.toMatchObject({ closed: true });
			expect(closeWorkItem).toHaveBeenCalledTimes(1);
		});
	});

	// issue #880 — the operator's forced age-out of one stalled liveness unit.
	// Issue #971 — an update is a run, and the acceptance criterion is that nothing
	// reasoning about a phase-against-a-worktree treats it as one. These four mutations
	// are that boundary at the API: reading it is the whole point, driving it is not.
	describe('a maintenance run (issue #971)', () => {
		const maintenanceRun = () =>
			makeRun({
				id: 'run-mx',
				kind: 'worker-update',
				phase: 'worker-update',
				status: 'running',
				repository: null,
				taskId: null,
				maintenanceRequestId: '11111111-1111-4111-8111-111111111111',
				maintenanceTarget: 'main',
			});

		it.each([
			['retryNow', () => caller.retryNow({ runId: 'run-mx' })],
			['terminate', () => caller.terminate({ runId: 'run-mx' })],
			['reset', () => caller.reset({ runId: 'run-mx' })],
			['forceReReview', () => caller.forceReReview({ runId: 'run-mx' })],
		] as const)('refuses %s with PRECONDITION_FAILED', async (_name, invoke) => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(maintenanceRun());

			await expect(invoke()).rejects.toMatchObject({
				code: 'PRECONDITION_FAILED',
				message: expect.stringContaining('machine maintenance'),
			});
			// Refused before anything is driven: no dispatch, no cancellation marker, no
			// service call.
			expect(createAndPublishDispatch).not.toHaveBeenCalled();
			expect(requestRunCancellation).not.toHaveBeenCalled();
			expect(resetRun).not.toHaveBeenCalled();
			expect(forceReReview).not.toHaveBeenCalled();
		});

		it('is returned by getById, because reading it is the point', async () => {
			vi.mocked(getRunByIdFromDb).mockResolvedValue(maintenanceRun());

			const run = await caller.getById({ id: 'run-mx' });

			expect(run).toMatchObject({
				id: 'run-mx',
				kind: 'worker-update',
				maintenanceTarget: 'main',
				repository: null,
				taskId: null,
			});
		});

		it('is listed, and can be isolated by its phase', async () => {
			vi.mocked(listRunsFromDb).mockResolvedValue({ data: [toListed(maintenanceRun())], total: 1 });

			const page = await caller.list({ phase: 'worker-update' });

			expect(page.data.map((row) => row.id)).toEqual(['run-mx']);
			expect(listRunsFromDb).toHaveBeenCalledWith(
				expect.objectContaining({ phase: 'worker-update' }),
			);
		});
	});
	describe('dismissStalled', () => {
		const DISMISSAL = {
			projectId: 'p1',
			repository: 'acme/widgets',
			unit: 'pull-request' as const,
			reference: '92',
			lastActivityAt: '2026-08-31T00:00:00.000Z',
		};

		it('records the unit key, the parsed instant, and the acting user', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const dismissedAt = new Date('2026-09-05T09:00:00.000Z');
			vi.mocked(recordStalledDismissal).mockResolvedValue({ dismissedAt });

			await expect(caller.dismissStalled(DISMISSAL)).resolves.toEqual({
				dismissedAt: dismissedAt.toISOString(),
			});
			expect(recordStalledDismissal).toHaveBeenCalledExactlyOnceWith({
				projectId: 'p1',
				repository: 'acme/widgets',
				unit: 'pull-request',
				reference: '92',
				lastActivityAt: new Date(DISMISSAL.lastActivityAt),
				dismissedBy: ADMIN_USER.id,
			});
		});

		// The row carries an FK to `projects`, so a bogus id must be refused here
		// rather than reaching Postgres as a constraint violation.
		it('refuses an unknown project without writing', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.dismissStalled({ ...DISMISSAL, projectId: 'p9' })).rejects.toThrowError(
				expect.objectContaining({ code: 'NOT_FOUND' }),
			);
			expect(recordStalledDismissal).not.toHaveBeenCalled();
		});

		it.each([
			['a non-ISO lastActivityAt', { lastActivityAt: 'yesterday' }],
			['an unknown unit kind', { unit: 'epic' as never }],
			['an empty reference', { reference: '' }],
		])('rejects %s at the input schema', async (_case, overrides) => {
			await expect(caller.dismissStalled({ ...DISMISSAL, ...overrides })).rejects.toThrow();
			expect(recordStalledDismissal).not.toHaveBeenCalled();
		});

		// A future instant is well-formed ISO but nothing could ever advance past it,
		// so storing one would suppress the unit's later stalled work for as long as
		// it named. The `<= now` bound is what makes the reappearance the classifier's
		// comparison promises always reachable.
		it('refuses a future lastActivityAt without writing', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));

			await expect(
				caller.dismissStalled({ ...DISMISSAL, lastActivityAt: '2100-01-01T00:00:00.000Z' }),
			).rejects.toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
			expect(recordStalledDismissal).not.toHaveBeenCalled();
		});
	});

	describe('putBack', () => {
		// A fresh (unclaimed) board dispatch for a specific card.
		const boardJobForCard = (itemId: string) =>
			createMockPmWebhookJob({
				projectId: 'p1',
				event: createMockPmEvent({ itemId }),
			});

		it('cancels a waiting pm dispatch and moves its card to backlog', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			const dispatch = makeDispatch({ state: 'pending', jobPayload: jobData, runId: null });
			vi.mocked(getDispatchById).mockResolvedValue(dispatch);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(dispatch);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: jobData.event.itemId,
				statusId: '61e4505c', // Planning status (starts planning phase)
				statusKey: 'planning',
				title: 'Test Card',
				url: 'https://github.com/acme/widgets/issues/1',
			});
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem, moveWorkItem }),
			} as never);

			const result = await caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' });

			expect(result).toEqual({ success: true });
			expect(getDispatchById).toHaveBeenCalledWith('dispatch-1');
			expect(cancelDispatchAndWake).toHaveBeenCalledWith('dispatch-1', expect.any(String));
			expect(getWorkItem).toHaveBeenCalledWith(jobData.event.itemId);
			expect(moveWorkItem).toHaveBeenCalledWith(jobData.event.itemId, 'backlog');
		});

		// Issue #1185: the card move is SWARM's own, so its board event never reaches
		// `pm-status` — Put back frees the ticket's WIP slot itself, after the move.
		it('releases the ticket’s WIP slot once the card is back in backlog', async () => {
			vi.mocked(releasePutBackTicketSlot).mockClear();
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			const dispatch = makeDispatch({ state: 'pending', jobPayload: jobData, runId: null });
			vi.mocked(getDispatchById).mockResolvedValue(dispatch);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(dispatch);
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({
					getWorkItem: vi.fn().mockResolvedValue({
						id: jobData.event.itemId,
						statusId: '61e4505c',
						statusKey: 'planning',
						title: 'Card',
						url: 'https://github.com/SmartTechBrewery/swarm/issues/7',
						taskRef: '7',
						taskRepository: 'SmartTechBrewery/swarm',
					}),
					moveWorkItem,
				}),
			} as never);

			await caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' });

			expect(releasePutBackTicketSlot).toHaveBeenCalledExactlyOnceWith('p1', jobData, {
				dispatchTaskId: dispatch.taskId,
				cardTaskRef: '7',
			});
			expect(moveWorkItem.mock.invocationCallOrder[0]).toBeLessThan(
				vi.mocked(releasePutBackTicketSlot).mock.invocationCallOrder[0] ?? 0,
			);
		});

		// Issue #1230: a card with no SCM artifact names its task by its own key, by the
		// same rule `pm-status` dispatched it under (`taskIdForRepository`).
		it('releases the slot keyed on the card’s own key for a card with no link', async () => {
			vi.mocked(releasePutBackTicketSlot).mockClear();
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			const dispatch = makeDispatch({ state: 'pending', jobPayload: jobData, runId: null });
			vi.mocked(getDispatchById).mockResolvedValue(dispatch);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(dispatch);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({
					getWorkItem: vi.fn().mockResolvedValue({
						id: jobData.event.itemId,
						statusId: '10001',
						statusKey: 'planning',
						title: 'Card',
						url: 'https://acme.atlassian.net/browse/VT-1538',
						ownTaskRef: 'VT-1538',
					}),
					moveWorkItem: vi.fn().mockResolvedValue(undefined),
				}),
			} as never);

			await caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' });

			expect(releasePutBackTicketSlot).toHaveBeenCalledExactlyOnceWith('p1', jobData, {
				dispatchTaskId: dispatch.taskId,
				cardTaskRef: 'VT-1538',
			});
		});

		it('releases no WIP slot when moving the card fails', async () => {
			vi.mocked(releasePutBackTicketSlot).mockClear();
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			const dispatch = makeDispatch({ state: 'pending', jobPayload: jobData, runId: null });
			vi.mocked(getDispatchById).mockResolvedValue(dispatch);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(dispatch);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({
					getWorkItem: vi.fn().mockResolvedValue({
						id: jobData.event.itemId,
						statusId: '61e4505c',
						statusKey: 'planning',
						title: 'Card',
						url: 'https://github.com/SmartTechBrewery/swarm/issues/7',
					}),
					moveWorkItem: vi.fn().mockRejectedValue(new Error('board down')),
				}),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/moving the board card to backlog failed/,
			);
			expect(releasePutBackTicketSlot).not.toHaveBeenCalled();
		});

		it('cancels an scm dispatch and moves the card found by its url', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const jobData = {
				projectId: 'p1',
				type: 'scm' as const,
				providerId: 'github' as const,
				event: {
					kind: 'pull-request-review' as const,
					reviewState: 'approved',
					repoFullName: 'acme/widgets',
					workItemId: '42',
					isCommentEvent: false,
				},
			};
			const dispatch = makeDispatch({
				state: 'pending',
				jobPayload: jobData as never,
				runId: null,
			});
			vi.mocked(getDispatchById).mockResolvedValue(dispatch);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(dispatch);

			// The contract's one-card lookup, not a whole-board read (issue #735): the
			// card backing the PR is asked for by repository and number. The issue
			// artifact is tried first — SWARM's card tracks the item, not the PR — so a
			// board that carries the PR itself answers on the second call.
			const findWorkItemForArtifact = vi
				.fn()
				.mockResolvedValueOnce(undefined)
				.mockResolvedValueOnce({ id: 'card-1', url: 'https://github.com/acme/widgets/pull/42' });
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ findWorkItemForArtifact, moveWorkItem }),
			} as never);

			const result = await caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' });

			expect(result).toEqual({ success: true });
			expect(findWorkItemForArtifact).toHaveBeenNthCalledWith(1, {
				repository: 'acme/widgets',
				kind: 'issue',
				number: '42',
			});
			expect(findWorkItemForArtifact).toHaveBeenNthCalledWith(2, {
				repository: 'acme/widgets',
				kind: 'pullRequest',
				number: '42',
			});
			expect(moveWorkItem).toHaveBeenCalledWith('card-1', 'backlog');
		});

		it('throws NOT_FOUND when the project does not exist', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/Project with ID "p1" not found/,
			);
		});

		it('throws NOT_FOUND when the dispatch does not exist', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(getDispatchById).mockResolvedValue(undefined);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/not found/,
			);
		});

		it('throws PRECONDITION_FAILED when the dispatch is already claimed (running)', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			vi.mocked(getDispatchById).mockResolvedValue(makeDispatch({ state: 'running' }));

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/is running and cannot be put back/,
			);
			expect(cancelDispatchAndWake).not.toHaveBeenCalled();
		});

		it('throws PRECONDITION_FAILED when the job is in an unsupported phase', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const jobData = {
				projectId: 'p1',
				type: 'scm' as const,
				providerId: 'github' as const,
				event: {
					kind: 'pull-request' as const,
					action: 'closed',
					merged: true,
					repoFullName: 'acme/widgets',
					workItemId: '42',
					isCommentEvent: false,
				},
			};
			vi.mocked(getDispatchById).mockResolvedValue(
				makeDispatch({ state: 'pending', phase: null, jobPayload: jobData as never }),
			);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/Job phase hint "resolve-conflicts" is not supported for Put back./,
			);
		});

		it('throws PRECONDITION_FAILED when the job has no linked card', async () => {
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));
			const jobData = {
				projectId: 'p1',
				type: 'scm' as const,
				providerId: 'github' as const,
				event: {
					kind: 'pull-request-review' as const,
					reviewState: 'approved',
					repoFullName: 'acme/widgets',
					workItemId: '42',
					isCommentEvent: false,
				},
			};
			vi.mocked(getDispatchById).mockResolvedValue(
				makeDispatch({ state: 'pending', phase: null, jobPayload: jobData as never }),
			);

			const findWorkItemForArtifact = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ findWorkItemForArtifact }),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/Job has no linked board card./,
			);
			expect(cancelDispatchAndWake).not.toHaveBeenCalled();
		});

		it('throws PRECONDITION_FAILED when the pm job status does not start planning or implementation', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			vi.mocked(getDispatchById).mockResolvedValue(
				makeDispatch({ state: 'pending', jobPayload: jobData }),
			);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: jobData.event.itemId,
				statusId: 'df73e18b', // In Review status (does not start planning or implementation)
				statusKey: 'inReview',
				title: 'Test Card',
				url: 'https://github.com/acme/widgets/issues/1',
			});
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem }),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/Work item status does not start a Planning or Implementation phase./,
			);
		});

		it('surfaces a claimed-in-the-meantime dispatch instead of moving the card', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);
			const jobData = createMockPmWebhookJob({ projectId: 'p1' });
			vi.mocked(getDispatchById).mockResolvedValue(
				makeDispatch({ state: 'pending', jobPayload: jobData }),
			);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(null);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: jobData.event.itemId,
				statusId: '61e4505c',
				statusKey: 'planning',
				title: 'Test Card',
				url: 'https://github.com/acme/widgets/issues/1',
			});
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem, moveWorkItem }),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).rejects.toThrow(
				/picked up while putting it back/,
			);
			expect(moveWorkItem).not.toHaveBeenCalled();
		});

		// #366: one board-card interaction fans out into several fresh dispatches
		// (the `reordered` + `edited` webhooks a drag fires, plus the Planning
		// self-enqueue), which the queue view folds into one row. Putting the card
		// back must silence that whole fold — but only the fold: never a different
		// card, a dispatch that owns a run, or one whose phase already resolved.
		it('cancels the other fresh board dispatches for the same card, and nothing else', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const CARD = 'PVTI_card_x';
			const primary = makeDispatch({
				id: 'dispatch-1',
				state: 'pending',
				phase: 'board',
				runId: null,
				jobPayload: boardJobForCard(CARD),
			});
			vi.mocked(getDispatchById).mockResolvedValue(primary);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(primary);
			vi.mocked(listWaitingDispatches).mockResolvedValue([
				primary,
				// Fresh same-card duplicates — folded into the put-back row, so cancelled.
				makeDispatch({
					id: 'dup-board',
					phase: 'board',
					runId: null,
					jobPayload: boardJobForCard(CARD),
				}),
				makeDispatch({
					id: 'dup-unclaimed',
					phase: null,
					runId: null,
					jobPayload: boardJobForCard(CARD),
				}),
				// Left alone: another card, a dispatch owning a run, and one whose
				// worker-resolved phase already advanced past `board`.
				makeDispatch({
					id: 'other-card',
					phase: 'board',
					runId: null,
					jobPayload: boardJobForCard('PVTI_other'),
				}),
				makeDispatch({
					id: 'owns-run',
					phase: 'board',
					runId: 'run-9',
					jobPayload: boardJobForCard(CARD),
				}),
				makeDispatch({
					id: 'resolved-planning',
					phase: 'planning',
					runId: null,
					jobPayload: boardJobForCard(CARD),
				}),
			]);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: CARD,
				statusId: '61e4505c', // Planning status
				statusKey: 'planning',
				title: 'X',
				url: 'https://github.com/acme/widgets/issues/1',
			});
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem, moveWorkItem }),
			} as never);

			const result = await caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' });
			expect(result).toEqual({ success: true });

			const cancelledIds = vi.mocked(cancelDispatchAndWake).mock.calls.map((call) => call[0]);
			expect(cancelledIds).toContain('dispatch-1'); // the canonical dispatch
			expect(cancelledIds).toContain('dup-board');
			expect(cancelledIds).toContain('dup-unclaimed');
			expect(cancelledIds).not.toContain('other-card');
			expect(cancelledIds).not.toContain('owns-run');
			expect(cancelledIds).not.toContain('resolved-planning');
			expect(moveWorkItem).toHaveBeenCalledWith(CARD, 'backlog');
		});

		it('cancels a legacy duplicate for the same card, but not a different legacy card', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const CARD = 'PVTI_legacy_card';
			const legacyBoardJobForCard = (itemNodeId: string) =>
				({
					type: 'github-projects',
					projectId: 'p1',
					event: {
						eventType: 'projects_v2_item',
						action: 'edited',
						itemNodeId,
						projectNodeId: 'PVT_board',
					},
				}) as never;
			const primary = makeDispatch({
				id: 'dispatch-1',
				state: 'pending',
				phase: 'board',
				runId: null,
				jobPayload: boardJobForCard(CARD),
			});
			vi.mocked(getDispatchById).mockResolvedValue(primary);
			vi.mocked(cancelDispatchAndWake).mockResolvedValue(primary);
			vi.mocked(listWaitingDispatches).mockResolvedValue([
				primary,
				makeDispatch({
					id: 'legacy-same-card',
					phase: 'board',
					runId: null,
					jobPayload: legacyBoardJobForCard(CARD),
				}),
				makeDispatch({
					id: 'legacy-other-card',
					phase: 'board',
					runId: null,
					jobPayload: legacyBoardJobForCard('PVTI_other_legacy_card'),
				}),
			]);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: CARD,
				statusId: '61e4505c',
				statusKey: 'planning',
				title: 'Legacy Card',
				url: 'https://github.com/acme/widgets/issues/1',
			});
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem, moveWorkItem }),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).resolves.toEqual({
				success: true,
			});

			const cancelledIds = vi.mocked(cancelDispatchAndWake).mock.calls.map((call) => call[0]);
			expect(cancelledIds).toContain('legacy-same-card');
			expect(cancelledIds).not.toContain('legacy-other-card');
		});

		it('still moves the card to backlog when cancelling a duplicate fails (best-effort)', async () => {
			const project = createMockProjectConfig({ id: 'p1' });
			vi.mocked(getProjectByIdFromDb).mockResolvedValue(project);

			const CARD = 'PVTI_card_y';
			const primary = makeDispatch({
				id: 'dispatch-1',
				state: 'pending',
				phase: 'board',
				runId: null,
				jobPayload: boardJobForCard(CARD),
			});
			vi.mocked(getDispatchById).mockResolvedValue(primary);
			vi.mocked(cancelDispatchAndWake).mockImplementation(async (id) => {
				if (id === 'dup-board') throw new Error('sibling was just claimed');
				return primary;
			});
			vi.mocked(listWaitingDispatches).mockResolvedValue([
				primary,
				makeDispatch({
					id: 'dup-board',
					phase: 'board',
					runId: null,
					jobPayload: boardJobForCard(CARD),
				}),
			]);

			const getWorkItem = vi.fn().mockResolvedValue({
				id: CARD,
				statusId: '61e4505c',
				statusKey: 'planning',
				title: 'Y',
				url: 'https://github.com/acme/widgets/issues/2',
			});
			const moveWorkItem = vi.fn().mockResolvedValue(undefined);
			vi.mocked(getPMProvider).mockReturnValue({
				createProvider: () => ({ getWorkItem, moveWorkItem }),
			} as never);

			await expect(caller.putBack({ jobId: 'dispatch-1', projectId: 'p1' })).resolves.toEqual({
				success: true,
			});
			expect(moveWorkItem).toHaveBeenCalledWith(CARD, 'backlog');
		});
	});

	// #281 task 4: reads need `contributor`, driving a run needs `member`, and the
	// unscoped cross-project list/queued views are bounded to the caller's
	// accessible projects. Exercised through an ordinary (non-admin) caller.
	describe('project-scoped authorization', () => {
		const ordinary = runsRouter.createCaller({ user: ORDINARY_USER });

		describe('list', () => {
			// issue #821 — the unscoped list is the global /runs screen's read, open to
			// every signed-in user and bounded to the projects they belong to.
			it('bounds the cross-project list for a non-admin to their own projects', async () => {
				vi.mocked(listAccessibleProjectIds).mockResolvedValue(['p1', 'p2']);
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

				await expect(ordinary.list({})).resolves.toEqual({ data: [], total: 0 });

				expect(listRunsFromDb).toHaveBeenCalledWith({
					limit: 50,
					offset: 0,
					projectIds: ['p1', 'p2'],
				});
			});

			it("carries the caller's own filters alongside the membership scope", async () => {
				vi.mocked(listAccessibleProjectIds).mockResolvedValue(['p1']);
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

				await ordinary.list({ status: 'failed', phase: 'review', limit: 10, offset: 20 });

				expect(listRunsFromDb).toHaveBeenCalledWith({
					status: 'failed',
					phase: 'review',
					limit: 10,
					offset: 20,
					projectIds: ['p1'],
				});
			});

			// Issue #1182 — a time window narrows within the membership scope, never past it.
			it('carries a since window alongside the membership scope', async () => {
				vi.mocked(listAccessibleProjectIds).mockResolvedValue(['p1']);
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });
				const since = '2026-07-09T00:00:00+02:00';

				await ordinary.list({ since });

				expect(listRunsFromDb).toHaveBeenCalledWith({
					limit: 50,
					offset: 0,
					startedSince: new Date(since),
					projectIds: ['p1'],
				});
			});

			// Issue #1339 — the operator MCP filters narrow within the scope, never past it.
			it("carries issue #1339's filters and ordering alongside the membership scope", async () => {
				vi.mocked(listAccessibleProjectIds).mockResolvedValue(['p1']);
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

				await ordinary.list({
					status: ['failed', 'deferred'],
					repository: 'acme/widgets',
					cli: 'codex',
					sort: 'completedAt',
					order: 'asc',
				});

				expect(listRunsFromDb).toHaveBeenCalledWith({
					status: ['failed', 'deferred'],
					repository: 'acme/widgets',
					cli: 'codex',
					sort: 'completedAt',
					order: 'asc',
					limit: 50,
					offset: 0,
					projectIds: ['p1'],
				});
			});

			// An empty scope must never reach the repository, whose `projectIds` filter
			// is skipped when empty — which would widen the query back to every project.
			it('returns an empty page, without querying, for a member of no project', async () => {
				vi.mocked(listAccessibleProjectIds).mockResolvedValue([]);

				await expect(ordinary.list({})).resolves.toEqual({ data: [], total: 0 });

				expect(listRunsFromDb).not.toHaveBeenCalled();
			});

			it('lets an instanceAdmin read the installation-wide list unfiltered', async () => {
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

				await caller.list({});

				expect(listRunsFromDb).toHaveBeenCalledWith({ limit: 50, offset: 0 });
				// The installation role answers on its own — no membership read at all.
				expect(listAccessibleProjectIds).not.toHaveBeenCalled();
			});

			it('denies an explicit projectId filter the caller is not a member of', async () => {
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.list({ projectId: 'p9' })).rejects.toThrowError(
					expect.objectContaining({ code: 'NOT_FOUND' }),
				);
				expect(listRunsFromDb).not.toHaveBeenCalled();
			});

			// The project-scoped visibility issue #647 preserves for a worker owner.
			it('still lets a contributor list the runs of a project they are enrolled in', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));
				vi.mocked(listRunsFromDb).mockResolvedValue({ data: [], total: 0 });

				await expect(ordinary.list({ projectId: 'p1' })).resolves.toEqual({ data: [], total: 0 });
				expect(listRunsFromDb).toHaveBeenCalledWith({ projectId: 'p1', limit: 50, offset: 0 });
			});
		});

		describe('queued', () => {
			it('denies the installation-wide queue to a non-admin, without reading the queue', async () => {
				await expect(ordinary.queued({})).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(listWaitingDispatches).not.toHaveBeenCalled();
				expect(listAccessibleProjectIds).not.toHaveBeenCalled();
			});

			it('lets an instanceAdmin read the installation-wide queue unfiltered', async () => {
				vi.mocked(toQueuedRuns).mockReturnValue([
					{ projectId: 'p1', type: 'github' },
					{ projectId: 'p2', type: 'github' },
				] as never);

				await expect(caller.queued({})).resolves.toEqual({
					items: [
						{ projectId: 'p1', type: 'github' },
						{ projectId: 'p2', type: 'github' },
					],
					noTrigger: [],
				});
			});

			it('still lets a contributor read the queue of a project they are enrolled in', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);
				vi.mocked(toQueuedRuns).mockReturnValue([{ projectId: 'p1', type: 'github' }] as never);

				await expect(ordinary.queued({ projectId: 'p1' })).resolves.toEqual({
					items: [{ projectId: 'p1', type: 'github' }],
					noTrigger: [],
				});
				expect(listWaitingDispatches).toHaveBeenCalledWith('p1');
			});
		});

		describe('stalled', () => {
			it('denies the installation-wide view to a non-admin, without reading either table', async () => {
				await expect(ordinary.stalled({})).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(listTaskActivitySince).not.toHaveBeenCalled();
				expect(listActiveDispatchTaskRefs).not.toHaveBeenCalled();
			});

			it('denies a project the caller is not a member of, hiding its existence', async () => {
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.stalled({ projectId: 'p9' })).rejects.toThrowError(
					expect.objectContaining({ code: 'NOT_FOUND' }),
				);
				expect(listTaskActivitySince).not.toHaveBeenCalled();
			});

			it('still lets a contributor read the stalled items of their own project', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(undefined);

				await expect(ordinary.stalled({ projectId: 'p1' })).resolves.toEqual([]);
				expect(listActiveDispatchTaskRefs).toHaveBeenCalledWith(['p1']);
			});
		});

		describe('wip', () => {
			it('denies the installation-wide view to a non-admin, without reading a slot', async () => {
				await expect(ordinary.wip({})).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(listWipSlots).not.toHaveBeenCalled();
			});

			it('denies a project the caller is not a member of, hiding its existence', async () => {
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.wip({ projectId: 'p9' })).rejects.toThrowError(
					expect.objectContaining({ code: 'NOT_FOUND' }),
				);
				expect(listWipSlots).not.toHaveBeenCalled();
			});

			it('still lets a contributor read the WIP usage of their own project', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.wip({ projectId: 'p1' })).resolves.toEqual([]);
				expect(listWipSlots).toHaveBeenCalledWith(['p1']);
			});
		});

		// issue #880 — dismissing writes a durable row, so it is gated at `member`
		// like every other mutation on this router, never at the `contributor` the
		// read it mirrors permits.
		describe('dismissStalled', () => {
			const DISMISSAL = {
				projectId: 'p1',
				repository: 'acme/widgets',
				unit: 'pull-request' as const,
				reference: '92',
				lastActivityAt: '2026-08-31T00:00:00.000Z',
			};

			it('hides the project’s existence from a non-member, without writing', async () => {
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.dismissStalled(DISMISSAL)).rejects.toThrowError(
					expect.objectContaining({ code: 'NOT_FOUND' }),
				);
				expect(recordStalledDismissal).not.toHaveBeenCalled();
			});

			it('refuses a contributor, who may read the view but not write to it', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.dismissStalled(DISMISSAL)).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(recordStalledDismissal).not.toHaveBeenCalled();
			});

			it('lets a member of the project dismiss', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));
				vi.mocked(getProjectByIdFromDb).mockResolvedValue(createMockProjectConfig({ id: 'p1' }));

				await expect(ordinary.dismissStalled(DISMISSAL)).resolves.toEqual({
					dismissedAt: new Date(0).toISOString(),
				});
				expect(recordStalledDismissal).toHaveBeenCalledOnce();
			});
		});

		describe('reads', () => {
			it('denies getById on a run in a project the caller cannot see with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', projectId: 'p1' }));
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.getById({ id: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
			});

			it('denies getById before resolving any attribution label (issue #446)', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', workerId: 'worker-1', workerUserId: 'user-1' }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.getById({ id: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({ code: 'NOT_FOUND' }),
				);
				expect(getWorker).not.toHaveBeenCalled();
				expect(getUserById).not.toHaveBeenCalled();
			});

			it('denies getLogs on a run in a project the caller cannot see with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', projectId: 'p1' }));
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.getLogs({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
			});

			it('denies getOutput on a run in a project the caller cannot see with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(makeRun({ id: 'run-1', projectId: 'p1' }));
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.getOutput({ runId: 'run-1', after: 0 })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
			});

			it('lets a contributor read a run in their project', async () => {
				const run = makeRun({ id: 'run-1', projectId: 'p1' });
				vi.mocked(getRunByIdFromDb).mockResolvedValue(run);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.getById({ id: 'run-1' })).resolves.toEqual({
					...run,
					attribution: null,
					preservedWorker: null,
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
					pendingRequest: null,
					retryScheduled: null,
					lateResultAccepted: null,
					reviewCapSpent: null,
					reviewCapOverrideOutstanding: null,
					reviewCapStop: null,
					resolveProblemAttempts: [],
					resolveProblemTicket: null,
					sharedCheckRepair: null,
				});
			});
		});

		describe('drive-run role boundary', () => {
			it('denies retryNow to a non-member with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'failed' }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.retryNow({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
				expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
			});

			it('denies terminate to a non-member with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'running' }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.terminate({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
				expect(requestRunCancellation).not.toHaveBeenCalled();
			});

			// The new retry-pending status must not open a hole in the role boundary
			// (issue #504): the access check runs before the status guard, so a
			// checkpointed row is refused exactly like any other.
			it.each([
				'retryNow',
				'terminate',
			] as const)('denies %s on a checkpointed run to a non-member', async (procedure) => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'checkpointed', checkpoint: CHECKPOINT }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary[procedure]({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
				expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
				expect(cancelDeferredRunInDb).not.toHaveBeenCalled();
			});

			it('forbids a contributor from retrying a run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'failed' }),
				);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.retryNow({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(reopenDispatchForManualRetry).not.toHaveBeenCalled();
			});

			it('lets a member terminate a running run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'running' }),
				);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));
				vi.mocked(requestRunCancellation).mockResolvedValue(undefined);

				await expect(ordinary.terminate({ runId: 'run-1' })).resolves.toEqual({
					runId: 'run-1',
					status: 'terminating',
				});
			});

			it('denies reset to a non-member with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'failed' }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.reset({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
				expect(resetRun).not.toHaveBeenCalled();
			});

			it('forbids a contributor from resetting a run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'failed' }),
				);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.reset({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(resetRun).not.toHaveBeenCalled();
			});

			it('denies forceReReview to a non-member with identical error shape as unknown run', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'completed', phase: 'review' }),
				);
				vi.mocked(getMembership).mockResolvedValue(undefined);

				await expect(ordinary.forceReReview({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({
						code: 'NOT_FOUND',
						message: 'Run with ID "run-1" not found',
					}),
				);
				expect(forceReReview).not.toHaveBeenCalled();
			});

			it('forbids a contributor from forcing a re-review', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'completed', phase: 'review' }),
				);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(ordinary.forceReReview({ runId: 'run-1' })).rejects.toThrowError(
					expect.objectContaining({ code: 'FORBIDDEN' }),
				);
				expect(forceReReview).not.toHaveBeenCalled();
			});

			it('lets a member force a re-review', async () => {
				vi.mocked(getRunByIdFromDb).mockResolvedValue(
					makeRun({ id: 'run-1', projectId: 'p1', status: 'completed', phase: 'review' }),
				);
				vi.mocked(getMembership).mockResolvedValue(membershipFor('member'));
				vi.mocked(forceReReview).mockResolvedValue({
					runId: 'run-1',
					prNumber: '508',
					continuation: 'respond-to-review',
					headSha: 'cafebabe',
					capOverride: 'granted',
					dispatch: 'scheduled',
					dispatchId: 'dispatch-9',
				});

				await expect(ordinary.forceReReview({ runId: 'run-1' })).resolves.toMatchObject({
					dispatch: 'scheduled',
				});
			});

			it('forbids a contributor from putting a queued item back', async () => {
				vi.mocked(getMembership).mockResolvedValue(membershipFor('contributor'));

				await expect(
					ordinary.putBack({ jobId: 'dispatch-1', projectId: 'p1' }),
				).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
				expect(getProjectByIdFromDb).not.toHaveBeenCalled();
			});
		});
	});
});
