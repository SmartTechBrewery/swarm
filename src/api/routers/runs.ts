import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import {
	findProjectRepository,
	scopeProjectToRepository,
} from '../../config/project-repository.js';
import type { ProjectConfig, ProjectRecord } from '../../config/schema.js';
import {
	type DispatchRow,
	getActiveDispatchByRunId,
	getDispatchById,
	listActiveDispatchTaskRefs,
	listDependencyWaits,
	listWaitingDispatches,
	reopenDispatchForManualRetry,
	takeOverStaleDispatchForManualRetry,
	WAITING_DISPATCH_STATES,
} from '../../db/repositories/dispatchesRepository.js';
import {
	findProjectRecordByIdFromDb,
	getProjectByIdFromDb,
	listAllProjectRecordsFromDb,
} from '../../db/repositories/projectsRepository.js';
import {
	hasOutstandingCapOverride,
	hasReviewInFlightAbove,
	hasSubmittedEveryPermittedVerdict,
	isLastPermittedVerdict,
	listActiveReviewSlotsForPullRequest,
	type PullRequestReviewSlot,
	REVIEW_SUPERSEDED_CAP,
	REVIEW_VERDICT_CAP,
	type ReviewCapBound,
	reviewCapBoundReached,
} from '../../db/repositories/reviewVerdictsRepository.js';
import {
	clearNextAttemptTrigger,
	listRunAttempts,
	type RunAttemptOutcome,
	type RunAttemptSummary,
	type RunAttemptTrigger,
	recordNextAttemptTrigger,
} from '../../db/repositories/runAttemptsRepository.js';
import {
	cancelDeferredRunInDb,
	countMergedPullRequestsByRepository,
	countRunsByStatusAndPhase,
	getLatestCompletedReviewRunForPullRequest,
	getRunByIdFromDb,
	getRunLogsFromDb,
	getRunOutputEvents,
	isPipelineRun,
	isRetryPendingStatus,
	type ListRunsFilter,
	type ListRunsSort,
	listResolveProblemAttempts,
	listRunsFromDb,
	listTaskActivitySince,
	type PipelineRunRow,
	type RunRow,
	recordRunCleanupBlocked,
	WORKER_UPDATE_RUN_PHASE,
} from '../../db/repositories/runsRepository.js';
import {
	listSharedCheckReportEpisodeIds,
	readEpisodeRepairs,
} from '../../db/repositories/sharedCheckFailuresRepository.js';
import {
	listStalledDismissals,
	recordStalledDismissal,
} from '../../db/repositories/stalledDismissalsRepository.js';
import { getUserById } from '../../db/repositories/usersRepository.js';
import { listWipSlots } from '../../db/repositories/wipSlotsRepository.js';
import {
	classifyDispatchClaim,
	type DispatchClaimLiveness,
} from '../../dispatch/claim-liveness.js';
import {
	applyCloseMergedWorkItem,
	type CloseMergedWorkItemPlan,
	type CloseMergedWorkItemRefusalReason,
	type CloseMergedWorkItemResult,
	planCloseMergedWorkItem,
} from '../../dispatch/close-merged-work-item.js';
import {
	type ConsistencyCheckResult,
	DEFAULT_CONSISTENCY_WINDOW_HOURS,
	MAX_CONSISTENCY_WINDOW_HOURS,
	runConsistencyCheck,
} from '../../dispatch/consistency-check.js';
import {
	cancelDispatchAndWake,
	createAndPublishDispatch,
	promoteDependencyWaits,
	publishDispatchWakeUp,
	scheduleCoalescedDispatch,
} from '../../dispatch/dispatcher.js';
import {
	ForceReReviewError,
	type ForceReReviewRefusal,
	type ForceReReviewVerdict,
	forceReReview,
	previewForceReReview,
} from '../../dispatch/force-re-review.js';
import {
	ITEM_ACTIVITY_LOOKBACK_MS,
	type ItemLivenessDismissal,
	ItemLivenessUnitKindSchema,
	type StalledItem,
	toStalledItems,
} from '../../dispatch/item-liveness.js';
import {
	jobContinuesPreservedCheckout,
	lostTransportPreservedWaitEndsAt,
	preservedCheckoutMachineUnknown,
	preservedContinuationKind,
} from '../../dispatch/preserved-worker.js';
import { dropCheckoutContinuation, reconstructRetryJob } from '../../dispatch/retry-payload.js';
import { awaitsReviewRecheck } from '../../dispatch/review-recheck-wait.js';
import { RunResetError, type RunResetRefusal, resetRun } from '../../dispatch/run-reset.js';
import {
	type SharedCheckRepair,
	sharedCheckRepairOf,
} from '../../dispatch/shared-check-repair-state.js';
import { releasePutBackTicketSlot } from '../../dispatch/wip-limit.js';
import {
	itemLivenessPolicyFor,
	loadWipUsageEntries,
	resolveReviewCapSpent,
	wipLimitFrom,
} from '../../dispatch/wip-usage-loader.js';
import { AgentCliSchema } from '../../harness/agent-cli.js';
import { ReasoningLevelSchema } from '../../harness/models.js';
import type { SwarmUser } from '../../identity/schema.js';
import { getWorker, getWorkers } from '../../identity/worker-service.js';
import { getPMProvider, requireProjectPMProvider } from '../../integrations/pm/registry.js';
import { requireProjectSCMProvider } from '../../integrations/scm/registry.js';
import { describeError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import {
	type Checkpoint,
	resolveMaxContinuations,
	resolveMaxContinuationsWithoutProgress,
} from '../../pipeline/checkpoint.js';
import { taskIdForRepository } from '../../pipeline/task-identity.js';
import { resolvePipelinePhaseForStatusKey } from '../../pm/pipeline.js';
import type { PMProvider } from '../../pm/types.js';
import {
	type CancellationOrigin,
	clearRunCancellation,
	getRunCancellationOrigin,
	isRunCancellationRequested,
	RUN_CANCELLED_MESSAGE,
	requestRunCancellation,
} from '../../queue/cancellation.js';
import {
	normalizeStoredJobPayload,
	type RecoveryMode,
	ResolveProblemJobSchema,
	repositoryForJob,
	type ScmWebhookJob,
	type SwarmJob,
	SwarmJobSchema,
} from '../../queue/jobs.js';
import { priorityFor, removePendingJobById } from '../../queue/producer.js';
import {
	deriveDispatchPhaseHint,
	deriveQueuedPhaseHint,
	type QueuedBoardOutcome,
	type QueuedRun,
	toQueuedRuns,
} from '../../queue/queued-runs.js';
import type { WipUsageEntry } from '../../queue/wip-usage.js';
import type { PullRequestDetails, SCMProvider } from '../../scm/types.js';
import {
	buildConflictCheckJob,
	conflictCheckCoalesceKey,
} from '../../triggers/handlers/resolve-conflicts.js';
import type { TriggerPhase } from '../../triggers/types.js';
import { GitWorktreeManager } from '../../worker/git-worktree-manager.js';
import { reconcileTerminatedWorktree } from '../../worktree/termination-cleanup.js';
import { accessibleProjectScope, assertInstanceAdmin, assertProjectAccess } from '../authz.js';
import {
	DEFAULT_SNAPSHOT_WINDOW_HOURS,
	type DispatchHistory,
	loadDispatchHistory,
	loadPipelineSnapshot,
	MAX_SNAPSHOT_WINDOW_HOURS,
	type PipelineSnapshot,
} from '../pipeline-snapshot.js';
import { authedProcedure, router } from '../trpc.js';

const QUEUED_WORK_ITEM_CACHE_TTL_MS = 30_000;

/**
 * What one board read established about a queued dispatch's backing card/PR.
 * `startsPhase` is a fact about the **card** — its current status maps to a
 * pipeline phase — which {@link resolveQueuedBoardOutcome} turns into a fact
 * about a *row* only where the card is still what decides that row's phase.
 */
interface QueuedWorkItemDetails {
	title?: string;
	url?: string;
	nodeId?: string;
	startsPhase?: boolean;
}

/**
 * The board read, cached per card/PR for {@link QUEUED_WORK_ITEM_CACHE_TTL_MS}.
 *
 * `readAt` is what keeps that window from turning a merely wrong label into a
 * *missing row* (issue #570): an entry cannot describe a dispatch enqueued after
 * it was written, so a card dragged to Todo a second after a `no-trigger` read
 * re-reads instead of inheriting that verdict and being filtered out of the queue
 * for the rest of the window.
 *
 * **A miss is cached too** — `details: null`, "the read ran and nothing backs this
 * row" (issue #735). It used to fall through uncached, which made the *common*
 * answer for an SCM row the one the window never covered: this endpoint is polled
 * every two seconds while anything is queued (`dashboard/src/lib/runs-refresh.ts`)
 * and enriches every row, so a pull request with no card on the board re-asked its
 * provider on every poll, forever. That is cheap on a GitHub board and expensive on
 * a Jira one, whose `findWorkItemForArtifact` is a documented bounded *scan* — the
 * board-budget failure issue #735 is about, reached from the other direction. A
 * *failed* read is still not cached: that is "unknown", not "nothing".
 */
const queuedWorkItemCache = new Map<
	string,
	{ expiresAt: number; readAt: number; details: QueuedWorkItemDetails | null }
>();

function queuedWorkItemCacheKey(item: QueuedRun): string | null {
	if (item.type === 'pm' && item.workItemNodeId) {
		return `${item.projectId}:${item.workItemNodeId}`;
	}
	if (item.type === 'scm' && item.prNumber) {
		return `${item.projectId}:${item.providerId ?? 'scm'}:${item.prNumber}`;
	}
	return null;
}

/**
 * The board outcome to report for `item`, given what the read established about
 * its card (issue #570) — `undefined` whenever nothing was proven about *this
 * row*, which is every case the filter must leave alone.
 *
 * Only a fresh, unresolved board dispatch is decided by the card's current
 * status, so the guards mirror the queue view's own board fold (`boardGroupKey`,
 * `dashboard/src/lib/queued-runs.ts`): a dispatch a worker already resolved a
 * phase for, and one that owns a run — a deferred Planning/Implementation retry,
 * whose card the Implementation phase itself moved to `inProgress` — are real
 * pending work the board no longer speaks for.
 */
function resolveQueuedBoardOutcome(
	item: QueuedRun,
	startsPhase: boolean | undefined,
): QueuedBoardOutcome | undefined {
	if (startsPhase === undefined) return undefined;
	if (item.type !== 'pm' || item.phaseHint !== 'board' || item.runId) return undefined;
	return startsPhase ? 'starts-phase' : 'no-trigger';
}

function withQueuedWorkItemDetails(item: QueuedRun, details: QueuedWorkItemDetails): QueuedRun {
	const boardOutcome = resolveQueuedBoardOutcome(item, details.startsPhase);
	return {
		...item,
		workItemTitle: details.title,
		workItemUrl: details.url,
		workItemNodeId: details.nodeId || item.workItemNodeId,
		...(boardOutcome ? { boardOutcome } : {}),
	};
}

async function resolveQueuedWorkItemDetails(
	item: QueuedRun,
	workItemNodeId: string,
): Promise<{ title?: string; url?: string; startsPhase: boolean } | null> {
	const project = await getProjectByIdFromDb(item.projectId);
	if (!project) return null;

	const manifest = getPMProvider(project.pm.type);
	if (!manifest) return null;

	const workItem = await manifest.createProvider(project).getWorkItem(workItemNodeId);
	// The provider already resolved its opaque native status into the canonical
	// pipeline key on the way out of the board read (ai/RULES.md §2).
	let startsPhase = false;
	if (workItem.statusKey) {
		const targetPhase = resolvePipelinePhaseForStatusKey(workItem.statusKey);
		if (targetPhase === 'planning' || targetPhase === 'implementation') {
			startsPhase = true;
		}
	}
	return {
		title: workItem.title || undefined,
		url: workItem.url || undefined,
		startsPhase,
	};
}

async function enrichQueuedWorkItem(item: QueuedRun): Promise<QueuedRun> {
	const cacheKey = queuedWorkItemCacheKey(item);
	if (!cacheKey) return item;

	const cached = queuedWorkItemCache.get(cacheKey);
	// A cached read describes only the dispatches that already existed when it was
	// taken (see `queuedWorkItemCache`). A cached miss leaves the row exactly as an
	// uncached miss does — untouched.
	if (cached && cached.expiresAt > Date.now() && cached.readAt >= Date.parse(item.enqueuedAt)) {
		return cached.details ? withQueuedWorkItemDetails(item, cached.details) : item;
	}

	try {
		// `undefined` is "no read happened" — no project on file, no manifest, an
		// unenrichable row — which is *unknown* rather than "nothing backs this row"
		// and so must not be cached, exactly like the failure the catch below handles.
		// `null` is the real, cacheable miss: the provider was asked and had no card.
		let details: QueuedWorkItemDetails | null | undefined;
		if (item.type === 'pm' && item.workItemNodeId) {
			const resolved = await resolveQueuedWorkItemDetails(item, item.workItemNodeId);
			if (resolved) {
				details = {
					title: resolved.title,
					url: resolved.url,
					nodeId: item.workItemNodeId,
					startsPhase: resolved.startsPhase,
				};
			}
		} else if (item.type === 'scm' && item.prNumber) {
			const project = await getProjectByIdFromDb(item.projectId);
			if (project) {
				const manifest = getPMProvider(project.pm.type);
				if (manifest) {
					const pm = manifest.createProvider(project);
					// The contract's one-card lookups, not a whole-board read filtered down to
					// one card (issue #735): this is a *lookup* — "which card backs this pull
					// request?" — and reading the board to answer it is what exhausted the
					// board credential's budget. Both artifact kinds are asked for, as the URL
					// match this replaced did; what keeps that from costing twice per poll on a
					// provider whose artifact lookup is a scan is that the miss is now cached
					// (see `queuedWorkItemCache`). `repo` is absent only on a dispatch enqueued
					// before it was recorded, where the URL suffix is all there is to go on —
					// and on a multi-repository project that suffix resolves against the
					// project's default repository entry, which is what `getProjectByIdFromDb`
					// scopes to. Cosmetic either way: a miss just leaves the row without its
					// card title.
					//
					// Called directly rather than through `findWorkItemForPullRequest`, whose
					// fail-open swallow is right for the automation gate and wrong here: it
					// would turn a transient provider failure into a `null` this then *caches*
					// as "nothing backs this row" for the whole window.
					const match = item.repo
						? ((await pm.findWorkItemForArtifact({
								repository: item.repo,
								kind: 'issue',
								number: item.prNumber,
							})) ??
							(await pm.findWorkItemForArtifact({
								repository: item.repo,
								kind: 'pullRequest',
								number: item.prNumber,
							})))
						: ((await pm.findWorkItemByUrlSuffix(`/issues/${item.prNumber}`)) ??
							(await pm.findWorkItemByUrlSuffix(`/pull/${item.prNumber}`)));
					details = match
						? { title: match.title || undefined, url: match.url || undefined, nodeId: match.id }
						: null;
				}
			}
		}

		if (details === undefined) return item;

		const readAt = Date.now();
		queuedWorkItemCache.set(cacheKey, {
			expiresAt: readAt + QUEUED_WORK_ITEM_CACHE_TTL_MS,
			readAt,
			details,
		});
		return details ? withQueuedWorkItemDetails(item, details) : item;
	} catch (error) {
		logger.debug('runs.queued: backing work item lookup failed; using fallback', {
			projectId: item.projectId,
			workItemNodeId: item.workItemNodeId,
			prNumber: item.prNumber,
			error: error instanceof Error ? error.message : String(error),
		});
		return item;
	}
}

/** Add the same backing Issue/PR metadata that the persisted runs list uses. */
async function enrichQueuedWorkItems(items: QueuedRun[]): Promise<QueuedRun[]> {
	return Promise.all(items.map(enrichQueuedWorkItem));
}

/**
 * The `runs.queued` response (issue #570). `items` is the queue — work that is
 * going to happen — and `noTrigger` carries the board dispatches this server's
 * own board read has already **proven** cannot start a phase, so no client has to
 * learn to hide them for itself and none can list them as pending work.
 *
 * The split is a *view*, not a lifecycle: every dispatch in either array is the
 * same row in the dispatch table, still claimed and settled exactly as before (a
 * `noTrigger` one settles as a no-trigger when a worker reaches it). Reported
 * rather than dropped because an accumulation of them is a real state — one
 * survived a router restart and was re-imported by the dispatch reconciler — so
 * the dashboard renders them as a collapsed, counted group.
 */
export interface QueuedRunsPage {
	items: QueuedRun[];
	noTrigger: QueuedRun[];
}

/**
 * Split enriched queue rows into {@link QueuedRunsPage}. Keys on the proven case
 * alone: a row whose board read failed, was unavailable, or doesn't decide its
 * phase carries no `boardOutcome` and stays in the default view — the enrichment
 * already fails open, and that behaviour has to survive the filter.
 */
function partitionQueuedRuns(items: QueuedRun[]): QueuedRunsPage {
	const page: QueuedRunsPage = { items: [], noTrigger: [] };
	for (const item of items) {
		if (item.boardOutcome === 'no-trigger') page.noTrigger.push(item);
		else page.items.push(item);
	}
	return page;
}

// `RunStatus`/`RunRow` are local (non-exported) types in the repository, so the
// router declares its own filter enums — keeping Zod the source of truth for the
// API boundary and rejecting garbage filter values before they reach the DB.
const RunStatusEnum = z.enum(['running', 'completed', 'failed', 'deferred', 'checkpointed']);
// `WORKER_UPDATE_RUN_PHASE` sits beside the seven `TriggerPhase`s (issue #971) so the
// list's existing phase filter can isolate maintenance runs; `kind`, not this, is
// what tells the two apart for anything that reasons about them.
const RunPhaseEnum = z.enum([
	'planning',
	'implementation',
	'review',
	'respond-to-review',
	'respond-to-ci',
	'resolve-conflicts',
	'resolve-problem',
	WORKER_UPDATE_RUN_PHASE,
]);

// Every time bound is an ISO 8601 string, not a coerced Date — no transformer is
// configured, so the wire is JSON.
const IsoInstant = z.string().datetime({ offset: true });

/**
 * `runs.list`'s input. Every filter past the original four (issue #1339 — the
 * operator MCP server's `runs_list`) is optional and has no default, so the
 * dashboard's and the CLI's existing calls send, and the repository receives,
 * exactly what they did before.
 */
export const ListRunsInputSchema = z.object({
	projectId: z.string().min(1).optional(),
	/** One status, or any of several (issue #1339). */
	status: z.union([RunStatusEnum, z.array(RunStatusEnum).min(1)]).optional(),
	phase: RunPhaseEnum.optional(),
	repository: z.string().min(1).optional(),
	taskId: z.string().min(1).optional(),
	prNumber: z.number().int().positive().optional(),
	// `worker_id` is a uuid column: a malformed id is refused here rather than as a
	// Postgres cast error.
	workerId: z.string().uuid().optional(),
	cli: AgentCliSchema.optional(),
	limit: z.number().int().positive().max(200).default(50),
	offset: z.number().int().nonnegative().default(0),
	// The list's time window (issue #1182): runs started at or after it. Kept as the
	// alias of `startedSince` that `swarm run list --since` sends.
	since: IsoInstant.optional(),
	startedSince: IsoInstant.optional(),
	startedBefore: IsoInstant.optional(),
	completedSince: IsoInstant.optional(),
	completedBefore: IsoInstant.optional(),
	sort: z.enum(['startedAt', 'completedAt'] satisfies [ListRunsSort, ...ListRunsSort[]]).optional(),
	order: z.enum(['asc', 'desc']).optional(),
});

/** `runs.pipelineSnapshot`'s input (issue #1340). */
export const PipelineSnapshotInputSchema = z.object({
	projectId: z.string().min(1),
	windowHours: z
		.number()
		.positive()
		.max(MAX_SNAPSHOT_WINDOW_HOURS)
		.default(DEFAULT_SNAPSHOT_WINDOW_HOURS),
});

/**
 * `runs.dispatchHistory`'s input fields (issue #1340), held unrefined so the MCP
 * tool can re-use the shape; the procedure adds the "name a task or a pull request"
 * rule on top ({@link DispatchHistoryInputSchema}).
 */
export const DispatchHistoryInputFields = z.object({
	projectId: z.string().min(1),
	repository: z.string().min(1).optional(),
	taskId: z.string().min(1).optional(),
	prNumber: z.string().min(1).optional(),
});

const DispatchHistoryInputSchema = DispatchHistoryInputFields.refine(
	(input) => input.taskId !== undefined || input.prNumber !== undefined,
	{ message: 'Name a taskId or a prNumber.' },
);

/**
 * `runs.stats`'s input fields (issue #1345), held unrefined so the MCP
 * `pipeline_stats` tool can re-use the shape; the procedure adds the "the period
 * must not end before it starts" rule on top ({@link PipelineStatsInputSchema}).
 * `until` defaults to the moment the procedure runs.
 */
export const PipelineStatsInputFields = z.object({
	projectId: z.string().min(1),
	since: IsoInstant,
	until: IsoInstant.optional(),
});

const PipelineStatsInputSchema = PipelineStatsInputFields.refine(
	(input) => input.until === undefined || Date.parse(input.until) >= Date.parse(input.since),
	{ message: '`until` must not be earlier than `since`.', path: ['until'] },
);

/**
 * One project's run and merge counts for a period (issue #1345) — `runs.stats`,
 * the operator MCP server's `pipeline_stats`. Every key absent from a tally had
 * nothing to count. `since`/`until` are the period actually counted, as ISO 8601.
 */
export interface PipelineStats {
	/**
	 * Pipeline runs started in the period, by the status each is in now. A canceled
	 * run (`failed` with a recorded cancellation) is counted as `cancelled`, not
	 * `failed` (issue #1482).
	 */
	runsByStatus: Record<string, number>;
	/** The same runs, by phase. */
	runsByPhase: Record<string, number>;
	/** Distinct pull requests merge automation merged in the period, per repository. */
	mergedPrsByRepository: Record<string, number>;
	since: string;
	until: string;
}

type ListRunsInput = z.infer<typeof ListRunsInputSchema>;

/**
 * Turn `runs.list`'s wire input into the repository filter: the ISO bounds become
 * instants and the PR number the `pr_number` text it is stored as. `since` and
 * `startedSince` are both lower bounds on the same column, so when both are sent
 * the later one is the one the pair means.
 */
function toListRunsFilter(input: ListRunsInput): ListRunsFilter {
	const { since, startedSince, startedBefore, completedSince, completedBefore, prNumber, ...rest } =
		input;
	const lowerBounds = [since, startedSince]
		.filter((value) => value !== undefined)
		.map((value) => new Date(value));
	const latestLowerBound = lowerBounds.length
		? new Date(Math.max(...lowerBounds.map((date) => date.getTime())))
		: undefined;
	return {
		...rest,
		...(prNumber !== undefined ? { prNumber: String(prNumber) } : {}),
		...(latestLowerBound ? { startedSince: latestLowerBound } : {}),
		...(startedBefore ? { startedBefore: new Date(startedBefore) } : {}),
		...(completedSince ? { completedSince: new Date(completedSince) } : {}),
		...(completedBefore ? { completedBefore: new Date(completedBefore) } : {}),
	};
}

function wakeJobId(dispatch: { id: string; wakeSeq: number }): string {
	return `dispatch_${dispatch.id}_w${dispatch.wakeSeq}`;
}

/**
 * How each reset refusal (`src/dispatch/run-reset.ts`) surfaces over tRPC. Two
 * come from issue #744 — nothing to reset, and a reset already under way — because
 * no other *pipeline* state may leave a run un-reset; the third is the maintenance
 * run this procedure has already refused above (issue #971), carried here so the
 * service's own refusal maps if it is ever reached another way.
 */
const RESET_REFUSAL_CODES: Record<RunResetRefusal, TRPCError['code']> = {
	'run-not-found': 'NOT_FOUND',
	'already-resetting': 'CONFLICT',
	'not-pipeline-work': 'PRECONDITION_FAILED',
};

/** How each force refusal (`src/dispatch/force-re-review.ts`) surfaces over tRPC. */
const FORCE_RE_REVIEW_REFUSAL_CODES: Record<ForceReReviewRefusal, TRPCError['code']> = {
	'run-not-found': 'NOT_FOUND',
	'project-not-found': 'PRECONDITION_FAILED',
	'respond-to-review-disabled': 'PRECONDITION_FAILED',
	'review-disabled': 'PRECONDITION_FAILED',
	'not-capped': 'PRECONDITION_FAILED',
	'missing-coordinates': 'PRECONDITION_FAILED',
	'missing-review-record': 'PRECONDITION_FAILED',
	// Issue #1040's two provider-decided refusals: a head that never moved and a
	// closed pull request are both "the state you acted on is not the state that is
	// there", which is what PRECONDITION_FAILED already means on this surface.
	'head-unchanged': 'PRECONDITION_FAILED',
	'pull-request-closed': 'PRECONDITION_FAILED',
};

/**
 * Re-open this run's own active dispatch for an immediate manual attempt, in
 * whichever of the two ways its current claim allows (issue #1017).
 *
 * The classification is the whole point. `getActiveDispatchByRunId` answers over
 * `ACTIVE_DISPATCH_STATES`, but only the two *waiting* ones were ever
 * re-openable, so a dispatch in `leased`/`running` fell through to a refusal —
 * correct for a claim a worker is honouring and flatly wrong for one abandoned
 * mid-hand-off, which is the shape that stranded a run for the whole lease window
 * and then some. `classifyDispatchClaim` (`../../dispatch/claim-liveness.ts`) is
 * what tells the two apart — on the lease alone, the one bound on the *execution*
 * rather than on the transport (PR #1021 review, F1) — and the abandoned one is
 * taken back here instead of waiting for the lease-expiry sweep to reach the same
 * verdict on its own cadence.
 *
 * Both writes are conditional on the facts the classification was made against — a
 * still-waiting state for one, the unchanged claim columns for the other — so a
 * claim that came alive in the window between keeps it, and the caller's
 * {@link alreadyRetrying} reports the lost race rather than a second attempt
 * starting.
 *
 * Throws {@link workerRunningPhase} for the one claim that must not be taken;
 * returns `null` when the conditional write found the row already moved.
 */
async function reopenActiveDispatchForRetry(
	active: DispatchRow,
	job: SwarmJob,
): Promise<DispatchRow | null> {
	const claim = classifyDispatchClaim(active);
	if (claim === 'executing') throw workerRunningPhase();
	return claim === 'stale'
		? takeOverStaleDispatchForManualRetry(active.id, job, active)
		: reopenDispatchForManualRetry(active.id, job);
}

/**
 * Mark the attempt a "Retry now" starts as the operator's (issue #1400), before its
 * dispatch can be claimed. Best-effort: losing the label must never refuse a retry.
 * Returns the moment recorded, for {@link unmarkRefusedRetry}; `undefined` when
 * nothing was recorded.
 */
async function markNextAttemptAsRetry(runId: string): Promise<Date | undefined> {
	try {
		return await recordNextAttemptTrigger(runId, 'retry');
	} catch (err) {
		logger.warn('retryNow: could not record the retry in the run’s attempt history', {
			runId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * Take back the "Retry now" marker of a retry that was refused or failed, so the next
 * automatic attempt is not credited to an action SWARM did not take. Only this call's
 * own marker is cleared, never a concurrent retry's. Best-effort, like the mark: the
 * refusal the operator is about to see must not be replaced by a bookkeeping error.
 */
async function unmarkRefusedRetry(runId: string, requestedAt: Date | undefined): Promise<void> {
	if (!requestedAt) return;
	try {
		await clearNextAttemptTrigger(runId, 'retry', requestedAt);
	} catch (err) {
		logger.warn('retryNow: could not take back the refused retry’s attempt-history marker', {
			runId,
			error: describeError(err),
		});
	}
}

/** One attempt as `runs.getAttempts` reports it. */
export interface RunAttemptView {
	id: string;
	seq: number;
	dispatchId: string | null;
	trigger: RunAttemptTrigger;
	requestedAt: Date | null;
	workerId: string | null;
	workerName: string | null;
	engine: string | null;
	model: string | null;
	startedAt: Date;
	endedAt: Date | null;
	/** Null while the attempt is still executing. */
	outcome: RunAttemptOutcome | null;
	error: string | null;
	failureDiagnosis: RunAttemptSummary['failureDiagnosis'];
	nextRetryAt: Date | null;
	exitCode: number | null;
	/** `0` means the attempt stored no output at all. */
	outputEventCount: number;
	outputTruncated: boolean;
}

async function readRunAttempts(runId: string): Promise<{
	attempts: RunAttemptView[];
	unattributedOutputEventCount: number;
}> {
	const { attempts, unattributedOutputEventCount } = await listRunAttempts(runId);
	const workerIds = [...new Set(attempts.flatMap((a) => (a.workerId ? [a.workerId] : [])))];
	let names = new Map<string, string>();
	if (workerIds.length > 0) {
		try {
			names = new Map((await getWorkers(workerIds)).map((w) => [w.id, w.displayName]));
		} catch (error) {
			logger.warn('runs.getAttempts: worker lookup failed; reporting ids without names', {
				runId,
				error: describeError(error),
			});
		}
	}
	return {
		attempts: attempts.map((a) => ({
			id: a.id,
			seq: a.seq,
			dispatchId: a.dispatchId,
			trigger: a.trigger,
			requestedAt: a.requestedAt,
			workerId: a.workerId,
			workerName: a.workerId ? (names.get(a.workerId) ?? null) : null,
			engine: a.engine,
			model: a.model,
			startedAt: a.startedAt,
			endedAt: a.endedAt,
			outcome: a.outcome as RunAttemptOutcome | null,
			error: a.error,
			failureDiagnosis: a.failureDiagnosis,
			nextRetryAt: a.nextRetryAt,
			exitCode: a.exitCode,
			outputEventCount: a.outputEventCount,
			outputTruncated: a.outputTruncated,
		})),
		unattributedOutputEventCount,
	};
}

/**
 * The retry lost a race — something else moved this run's dispatch between the
 * read that judged it retryable and the conditional write that would have
 * re-opened it (a double-click, a concurrent retry taking the unique active-run
 * index, or the automatic pickup getting there first).
 *
 * Deliberately **not** the refusal for a dispatch a worker holds (issue #1017):
 * the two used to share this message, so an operator whose run was stranded
 * behind an abandoned claim was told to wait for a retry that was never going to
 * arrive. {@link workerRunningPhase} is that case's own message now, and neither
 * is reachable for a claim whose lease has lapsed — that one is taken over and
 * retried.
 */
function alreadyRetrying(): TRPCError {
	return new TRPCError({
		code: 'CONFLICT',
		message: 'This run is already retrying. Refresh to see its current status.',
	});
}

/**
 * Make sure "Retry now" never dispatches a continuation the eligibility gate will
 * refuse as `preserved-worker-unknown` (issue #1101): a payload that adopts a
 * preserved checkout, on a run that bound a machine but records none for that
 * checkout. The verdict is the worker's own pin-read predicate, so the API and the
 * gate cannot disagree about which rows are unplaceable.
 *
 * A **fresh-start** retry (`startFresh`, what the dashboard labels "Retry now" /
 * "Recheck and retry") never asked to continue anything — the intent was only
 * inherited from the stored payload, typically a `'checkpoint'` the run's earlier
 * continuation left on `runs.job_payload`. It is dropped, so the phase restarts on any
 * eligible worker, as the label promises. A retry that is **itself** a continuation
 * ("Continue now", "Resume") cannot be placed at all, so it is refused up front with
 * the gate's reason and the one action that ends it, instead of parking a dispatch on
 * `worker-authorization` until its budget runs out.
 */
/**
 * Whether a manual retry of a **failed** run re-enters the session it preserved on its
 * pinned machine (issue #1141), rather than starting fresh as a failed run's retry
 * otherwise does. A pinned continuation whose machine lost its transport and never came
 * back settles `failed` while keeping its pin and session — that is the whole point of
 * handing it to the operator — and its stored payload still asks to resume the session.
 * Starting fresh there would drop that intent, so the retry would run unpinned anywhere
 * and silently redo the work the operator was told "Retry now" continues.
 *
 * A checkpoint or delivery continuation needs no help here: the inherited
 * `'checkpoint'`/`resumeDelivery` survives a fresh-session rebuild. A CLI/model
 * override cannot re-enter another CLI's session, so it keeps the fresh start.
 */
function failedRunContinuesPreservedSession(
	run: {
		status: string;
		agentSessionId: string | null;
		recovery: { preservedWorkerId?: string | null } | null;
	},
	payload: SwarmJob,
	applyingOverride: boolean,
): boolean {
	return (
		run.status === 'failed' &&
		!applyingOverride &&
		Boolean(run.recovery?.preservedWorkerId) &&
		Boolean(run.agentSessionId) &&
		preservedContinuationKind(payload) === 'session'
	);
}

function placeableRetryJob(
	job: SwarmJob,
	run: {
		id: string;
		workerId: string | null;
		recovery: { preservedWorkerId?: string | null } | null;
	},
	startFresh: boolean,
): SwarmJob {
	if (!jobContinuesPreservedCheckout(job) || !preservedCheckoutMachineUnknown(run)) return job;
	if (startFresh) {
		logger.info(
			'retryNow: dropping an inherited checkout continuation whose machine is not recorded; restarting the phase',
			{
				runId: run.id,
				recoveryMode: job.recoveryMode,
				implementationBranchProvisioned: job.implementationBranchProvisioned,
			},
		);
		return dropCheckoutContinuation(job);
	}
	throw new TRPCError({
		code: 'PRECONDITION_FAILED',
		message: `Cannot continue run "${run.id}" — it continues work preserved in a checkout on one specific machine, but SWARM has no record of which machine holds that checkout, so no worker could take it. To give up the preserved work and restart this phase from scratch on any worker, use "Reset & restart".`,
	});
}

/**
 * `retryNow`'s refusal for an active dispatch whose stored payload no longer parses
 * as a `SwarmJob` — shared with `previewAction` so a dry run reports it verbatim.
 */
function staleDispatchPayload(runId: string): TRPCError {
	return new TRPCError({
		code: 'PRECONDITION_FAILED',
		message: `Cannot retry run "${runId}" — its dispatch payload no longer validates.`,
	});
}

/**
 * A worker holds an unexpired claim on this run's dispatch (issue #1017), so the
 * phase may genuinely be executing there — or be one round trip from reporting its
 * result — whether or not its transport is currently up, since a phase outlives the
 * session it was pushed on (issue #718). Retrying would run it twice, so it is
 * refused, and the message names the actual obstacle and the lever that clears it.
 */
function workerRunningPhase(): TRPCError {
	return new TRPCError({
		code: 'CONFLICT',
		message:
			'A worker is running this phase right now. Terminate the run first if you need to start it over.',
	});
}

/**
 * Cancel the *other* fresh board dispatches for one card while putting it back
 * (issue #366). A single board-card interaction fans out into several dispatches
 * for the same card — the two `projects_v2_item` webhooks a drag fires
 * (`reordered` + `edited`) and the synthetic Planning→Implementation
 * self-enqueue — which the queue view folds into one row. Putting the item back
 * means none of them should fire, so its duplicates are cancelled here rather
 * than left to no-op one by one at claim time (and reappear as a stale queue
 * row). Cancel-only and best-effort: it never touches a dispatch that already
 * owns a run (`runId` — a deferred/resuming run), and a sibling that was just
 * claimed simply fails its conditional cancel.
 *
 * Its filter mirrors the queue view's fold (`boardGroupKey` in
 * `dashboard/src/lib/queued-runs.ts`) exactly: only *unresolved* board
 * dispatches (phase hint still `board`) are folded into the put-back row, so a
 * sibling whose worker-resolved phase is already `planning`/`implementation`
 * renders on its own row and must not be silently cancelled here.
 */
async function cancelDuplicateBoardDispatches(
	projectId: string,
	workItemNodeId: string,
	keepDispatchId: string,
): Promise<void> {
	const siblings = await listWaitingDispatches(projectId);
	const duplicates = siblings.filter((sibling) => {
		const payload = normalizeStoredJobPayload(sibling.jobPayload);
		return (
			sibling.id !== keepDispatchId &&
			!sibling.runId &&
			payload.type === 'pm' &&
			payload.event.itemId === workItemNodeId &&
			deriveDispatchPhaseHint(sibling) === 'board'
		);
	});
	for (const duplicate of duplicates) {
		await cancelDispatchAndWake(
			duplicate.id,
			'Put back to Backlog from the dashboard (duplicate board dispatch)',
		).catch(() => null);
	}
}

/**
 * Settle a just-cancelled deferred run's checkout (issue #361). Best-effort: the
 * dispatch and row are already terminally cancelled, so a filesystem/DB hiccup
 * here must never fail the termination the user asked for — it is logged and the
 * worktree is left for the retention sweep. When settlement retains protected
 * work, its blocked reason is recorded on the run without touching the cancelled
 * dispatch (`recordRunCleanupBlocked`).
 *
 * `repository` is the run's own (`runs.repository`), so the worktree manager is built
 * from the repository entry the run actually held rather than the project's default
 * one (issue #684 phase 2) — a project spanning several repositories has a distinct
 * `baseBranch`/`branchPrefix` per entry. A repository the project no longer owns
 * throws out of the read into the same best-effort catch as everything else here.
 */
async function reconcileDeferredTermination(
	runId: string,
	projectId: string,
	repository: string,
	taskId: string,
	preservedSession: string | null,
): Promise<void> {
	try {
		const project = await getProjectByIdFromDb(projectId, repository);
		if (!project) return;
		const result = await reconcileTerminatedWorktree(
			new GitWorktreeManager(project),
			projectId,
			taskId,
			preservedSession,
			false,
		);
		if (result.outcome === 'blocked') {
			await recordRunCleanupBlocked(runId, result.blockedReason);
		}
	} catch (error) {
		logger.warn(
			'runs.terminate: deferred worktree settlement failed (retention sweep will repair)',
			{ projectId, taskId, error: describeError(error) },
		);
	}
}

/**
 * Display labels for the worker that executed a run and the SWARM user who owns
 * it (ADR-004 §4, issue #446) — the read side of the attribution the row records
 * at dispatch. Ids are carried alongside the names so the UI can fall back to an
 * id when a name no longer resolves.
 */
export interface RunAttribution {
	workerId: string | null;
	workerName: string | null;
	userId: string | null;
	userDisplayName: string | null;
}

/**
 * Resolve a run's recorded worker/user into display labels, or `null` when the
 * row records no attribution at all — an unfederated run, and every row written
 * before the columns existed.
 *
 * Each field is named explicitly rather than spreading a worker/user row, the
 * same way `assembleDashboardWorker` assembles its dashboard view
 * (`src/identity/worker-enrollment-service.ts`): no credential hash and no
 * config may ride along on a run payload.
 *
 * `workerUserId ?? worker.ownerUserId`: a run dispatched before phase 1/2 of
 * issue #398 has a `worker_id` but no `worker_user_id`, so the worker row's
 * current owner is the best attribution available for it.
 *
 * A failed lookup degrades to null names rather than throwing — a deleted worker
 * or user must not turn the run detail page into an error.
 *
 * `workerName` falls back to a maintenance run's recorded `maintenance_machine`
 * when the worker row no longer resolves (issue #971) — the same fallback
 * {@link withWorkerNames} applies to the list, for the same reason: a run whose
 * subject *is* a machine has to keep naming it after that machine is retired. A row
 * carrying only that name still resolves an attribution rather than `null`.
 */
/**
 * Narrow a run to pipeline work, refusing a maintenance run in the operator's own
 * words (issue #971).
 *
 * An **assertion signature**, not a returning one: a function that merely *returns*
 * a `PipelineRunRow` does not narrow the caller's own `run` variable, so the
 * mutations below would still see `string | null` where they pass `run.taskId` into
 * a dispatch. Called at the top of each mutation that drives a
 * phase-against-a-worktree, so the refusal is the *same* refusal in four places and
 * the rest of each one compiles unchanged.
 *
 * `getById`, `getLogs`, `getOutput` and `list` are deliberately left alone: reading
 * a maintenance run is the whole point of recording it.
 */
function requirePipelineRun(run: RunRow, runId: string): asserts run is PipelineRunRow {
	if (isPipelineRun(run)) return;
	throw new TRPCError({
		code: 'PRECONDITION_FAILED',
		message:
			`Run "${runId}" is machine maintenance, not pipeline work, so it cannot be retried, ` +
			`reset, or terminated from here. Ask the machine again with ` +
			`\`swarm workers update <worker-id> <ref>\`.`,
	});
}

/**
 * The status gate of `retryNow`, shared with {@link previewRunAction} so a dry run
 * refuses with exactly the real call's wording.
 */
function requireRetryableStatus(run: RunRow, runId: string): void {
	if (run.status === 'deferred' || run.status === 'failed' || run.status === 'checkpointed') {
		return;
	}
	throw new TRPCError({
		code: 'PRECONDITION_FAILED',
		message: `Only a deferred, checkpointed, or failed run can be retried; run "${runId}" is ${run.status}.`,
	});
}

/** The run mutations {@link previewRunAction} can describe without performing. */
export const PreviewableRunActionSchema = z.enum(['reset', 'retryNow']);
export type PreviewableRunAction = z.infer<typeof PreviewableRunActionSchema>;

/**
 * What `runs.reset` or `runs.retryNow` would do to one run, without doing it (issue
 * #1346) — the dry run of the operator MCP server's `run_reset` and
 * `dispatch_redispatch_now` tools.
 *
 * `wouldRefuse` is the refusal the real call would answer with, in its own code and
 * wording, for every precondition that can be read without acting: a maintenance
 * run, a status `retryNow` does not accept, a dispatch a worker is executing, a
 * missing payload. It is `null` when none applies — which is not a promise: the real
 * call re-reads everything, and a race (or a precondition only the write itself
 * reaches, such as an unplaceable continuation) can still refuse it.
 */
export interface RunActionPreview {
	action: PreviewableRunAction;
	run: {
		id: string;
		projectId: string;
		kind: string;
		phase: string;
		status: string;
		repository: string | null;
		taskId: string | null;
		prNumber: string | null;
	};
	activeDispatch: {
		id: string;
		state: string;
		waitReason: string | null;
		availableAt: string;
		/** `waiting`, `executing` (a worker holds a live lease) or `stale` (the lease lapsed). */
		claim: string;
	} | null;
	wouldRefuse: { code: TRPCError['code']; message: string } | null;
	/** `reset`: `restarted` or `terminated`; `retryNow`: `retrying`. `null` when refused. */
	expectedOutcome: 'restarted' | 'terminated' | 'retrying' | null;
	/** The changes the real call would make, in order, in the operator's terms. */
	intendedChanges: string[];
}

/** Run a throwing guard and capture its refusal instead. */
function refusalOf(guard: () => void): RunActionPreview['wouldRefuse'] {
	try {
		guard();
		return null;
	} catch (error) {
		if (error instanceof TRPCError) return { code: error.code, message: error.message };
		throw error;
	}
}

type RunActionVerdict = Pick<
	RunActionPreview,
	'wouldRefuse' | 'expectedOutcome' | 'intendedChanges'
>;

function refusedVerdict(
	wouldRefuse: NonNullable<RunActionPreview['wouldRefuse']>,
): RunActionVerdict {
	return { wouldRefuse, expectedOutcome: null, intendedChanges: [] };
}

/** `retryNow`'s readable preconditions, in the order the mutation checks them. */
function previewRetryNow(
	run: RunRow,
	active: DispatchRow | undefined,
	claim: DispatchClaimLiveness | null,
): RunActionVerdict {
	const badStatus = refusalOf(() => requireRetryableStatus(run, run.id));
	if (badStatus) return refusedVerdict(badStatus);
	const budgets = 'Reset its automatic and rate-limit retry budgets to zero.';
	if (active) {
		if (!SwarmJobSchema.safeParse(active.jobPayload).success) {
			const error = staleDispatchPayload(run.id);
			return refusedVerdict({ code: error.code, message: error.message });
		}
		if (claim === 'executing') {
			const error = workerRunningPhase();
			return refusedVerdict({ code: error.code, message: error.message });
		}
		return {
			wouldRefuse: null,
			expectedOutcome: 'retrying',
			intendedChanges: [
				claim === 'stale'
					? `Take back dispatch ${active.id}, whose worker's lease has lapsed, and re-open it for an immediate attempt.`
					: `Re-open dispatch ${active.id} (${active.state}) for an immediate attempt.`,
				budgets,
			],
		};
	}
	if (!run.jobPayload) {
		return refusedVerdict({
			code: 'PRECONDITION_FAILED',
			message: `Cannot retry run "${run.id}" — it was created without a job payload.`,
		});
	}
	return {
		wouldRefuse: null,
		expectedOutcome: 'retrying',
		intendedChanges: [
			'Create a fresh manual-retry dispatch from the run’s stored job payload.',
			budgets,
		],
	};
}

/** What `resetRun` would do — it never refuses a pipeline run (issue #744), so this lists what it discards. */
async function previewReset(
	run: RunRow,
	active: DispatchRow | undefined,
): Promise<RunActionVerdict> {
	const project = await getProjectByIdFromDb(run.projectId, run.repository ?? undefined);
	const intendedChanges: string[] = [];
	if (run.status === 'running') {
		intendedChanges.push('Stop the run’s live agent and wait (up to 15s) for it to stop.');
	}
	if (active) {
		intendedChanges.push(
			`Cancel its active dispatch ${active.id} (${active.state}), even if a worker claimed it.`,
		);
	}
	const preservedWorkerId = run.recovery?.preservedWorkerId;
	intendedChanges.push(
		'Clear its cancellation flag.',
		'Tear down its checkout and worktree lease, discarding uncommitted and unpushed work.',
		preservedWorkerId
			? `Clear its recovery record, abandoning the checkout preserved on worker ${preservedWorkerId}.`
			: 'Clear its recovery record and captured agent session.',
	);
	let terminalReason: string | null = null;
	if (run.jobPayload === null) {
		terminalReason = 'Settle the run as failed: it has no job payload to re-dispatch.';
	} else if (!project) {
		terminalReason = `Settle the run as failed: its project "${run.projectId}" no longer exists.`;
	}
	intendedChanges.push(
		terminalReason ?? 'Re-dispatch its phase from the stored payload as a fresh first attempt.',
	);
	return {
		wouldRefuse: null,
		expectedOutcome: terminalReason ? 'terminated' : 'restarted',
		intendedChanges,
	};
}

async function previewRunAction(
	action: PreviewableRunAction,
	run: RunRow,
): Promise<RunActionPreview> {
	const active = await getActiveDispatchByRunId(run.id);
	const claim = active ? classifyDispatchClaim(active) : null;
	const base = {
		action,
		run: {
			id: run.id,
			projectId: run.projectId,
			kind: run.kind,
			phase: run.phase,
			status: run.status,
			repository: run.repository,
			taskId: run.taskId,
			prNumber: run.prNumber,
		},
		activeDispatch:
			active && claim
				? {
						id: active.id,
						state: active.state,
						waitReason: active.waitReason,
						availableAt: active.availableAt.toISOString(),
						claim,
					}
				: null,
	};
	const notPipeline = refusalOf(() => requirePipelineRun(run, run.id));
	if (notPipeline) return { ...base, ...refusedVerdict(notPipeline) };
	const verdict =
		action === 'retryNow' ? previewRetryNow(run, active, claim) : await previewReset(run, active);
	return { ...base, ...verdict };
}

/**
 * What `runs.forceReReview` would do for one run, without doing it (issue #1348) —
 * the dry run of the operator MCP server's `pr_force_re_review` tool. The review-cap
 * state is `runs.getById`'s own three cap fields, read from the same ledger read;
 * the rest is the force service's own guard sequence run without its writes
 * ({@link previewForceReReview}), so `wouldRefuse` is the real call's refusal in its
 * own code and wording.
 */
export interface ForceReReviewPreview
	extends Omit<ForceReReviewVerdict, 'refusal'>,
		Pick<RunActionVerdict, 'wouldRefuse' | 'intendedChanges'> {
	run: {
		id: string;
		projectId: string;
		phase: string;
		status: string;
		repository: string | null;
		prNumber: string | null;
		reviewVerdict: string | null;
	};
	/** As on `runs.getById`: which bound stopped this run's pull request, or `null`. */
	reviewCapStop: ReviewCapBound | null;
	/** As on `runs.getById`: whether this run's verdict spent the allowance. */
	reviewCapSpent: boolean | null;
	/** As on `runs.getById`: whether an operator's grant is recorded and unspent. */
	reviewCapOverrideOutstanding: boolean | null;
}

/** The changes a forced continuation makes, in the order the service makes them. */
function forceReReviewChanges(verdict: ForceReReviewVerdict): string[] {
	const pr = verdict.prNumber ? `PR #${verdict.prNumber}` : 'the pull request';
	const grant = `Grant ${pr} one review past the review cap (a grant already recorded is reused).`;
	const dispatch =
		verdict.continuation === 'respond-to-review'
			? `Dispatch Respond-to-review answering the capped review of ${verdict.reviewedHeadSha}; the Review that follows it spends the grant.`
			: `Dispatch one Review of ${pr}'s current head ${verdict.currentHeadSha}, which spends the grant.`;
	return [
		grant,
		`${dispatch} A forced dispatch already live for the same head is reported, not duplicated.`,
	];
}

async function previewForceReReviewForRun(run: RunRow): Promise<ForceReReviewPreview> {
	const slots = await readReviewCapSlots(run);
	const base = {
		run: {
			id: run.id,
			projectId: run.projectId,
			phase: run.phase,
			status: run.status,
			repository: run.repository,
			prNumber: run.prNumber,
			reviewVerdict: run.reviewVerdict,
		},
		reviewCapStop: resolveReviewCapStop(run, slots),
		reviewCapSpent: resolveReviewCapSpent(run, slots),
		reviewCapOverrideOutstanding: resolveReviewCapOverrideOutstanding(run, slots),
	};
	const notPipeline = refusalOf(() => requirePipelineRun(run, run.id));
	if (notPipeline) {
		return {
			...base,
			continuation: null,
			prNumber: run.prNumber,
			reviewedHeadSha: null,
			currentHeadSha: null,
			pullRequestState: null,
			headMoved: null,
			wouldRefuse: notPipeline,
			intendedChanges: [],
		};
	}
	let verdict: ForceReReviewVerdict;
	try {
		verdict = await previewForceReReview(run.id);
	} catch (error) {
		throw new TRPCError({
			code: 'INTERNAL_SERVER_ERROR',
			message: `Failed to preview a forced re-review for run "${run.id}": ${describeError(error)}`,
		});
	}
	const { refusal, ...facts } = verdict;
	return {
		...base,
		...facts,
		wouldRefuse: refusal
			? { code: FORCE_RE_REVIEW_REFUSAL_CODES[refusal.reason], message: refusal.message }
			: null,
		intendedChanges: refusal ? [] : forceReReviewChanges(verdict),
	};
}

/**
 * The conflict check `runs.recheckMergeability` schedules, and the pull request's
 * live state it is decided from (issue #1348) — also the dry run of the operator MCP
 * server's `pr_recheck_mergeability` tool.
 */
export interface MergeabilityRecheckPlan {
	projectId: string;
	repository: string;
	prNumber: number;
	/** The pull request as its provider reports it now; `mergeable` is `null` while it computes. */
	pullRequest: Pick<
		PullRequestDetails,
		'state' | 'headSha' | 'headBranch' | 'baseBranch' | 'mergeable'
	>;
	/** The base the check is keyed on: the pull request's own. */
	baseBranch: string;
	/** The coalesce key a pending check for this pull request and base is superseded under. */
	coalesceKey: string;
	/** The per-PR conflict-check job, exactly as the resolve-conflicts fan-out schedules it. */
	job: ScmWebhookJob;
	wouldRefuse: { code: TRPCError['code']; message: string } | null;
	intendedChanges: string[];
}

/** What `runs.recheckMergeability` returns once the check is scheduled. */
export interface MergeabilityRecheckResult {
	projectId: string;
	repository: string;
	prNumber: number;
	baseBranch: string;
	coalesceKey: string;
	scheduled: true;
}

/**
 * Resolve the project scoped to `repository` and read the pull request from the
 * project's own provider. A repository the project does not own reads as not found;
 * a provider read that fails is an internal failure, since nothing may be decided
 * from a read that did not happen.
 */
async function readProjectPullRequest(input: PullRequestStatusInput): Promise<{
	project: ProjectConfig;
	provider: SCMProvider;
	details: PullRequestDetails;
}> {
	const record = await findProjectRecordByIdFromDb(input.projectId);
	if (!record || !findProjectRepository(record, input.repository)) {
		throw new TRPCError({
			code: 'NOT_FOUND',
			message: `Project "${input.projectId}" has no repository "${input.repository}".`,
		});
	}
	const project = scopeProjectToRepository(record, input.repository);
	const provider = requireProjectSCMProvider(project);
	try {
		return { project, provider, details: await provider.getPullRequest(project, input.prNumber) };
	} catch (error) {
		throw new TRPCError({
			code: 'INTERNAL_SERVER_ERROR',
			message: `Could not read pull request #${input.prNumber} in ${input.repository} from its provider: ${describeError(error)}`,
		});
	}
}

/**
 * One pull request's current state as the project's source-control provider
 * reports it (issue #1441) — the operator MCP server's `pr_live_state` tool. The
 * provider's `closed` + `merged` pair is folded into the three states an operator
 * names: `open`, `merged`, `closed` (closed without merging).
 */
export interface PullRequestLiveState {
	projectId: string;
	repository: string;
	prNumber: number;
	state: 'open' | 'merged' | 'closed';
	headSha: string;
	headBranch: string;
	baseBranch: string;
}

/** The live state of one pull request, read from the project's own provider. */
async function readPullRequestLiveState(
	input: PullRequestLiveStateInput,
): Promise<PullRequestLiveState> {
	const { project, details } = await readProjectPullRequest(input);
	return {
		projectId: project.id,
		repository: project.repo,
		prNumber: input.prNumber,
		state: details.merged ? 'merged' : details.state,
		headSha: details.headSha,
		headBranch: details.headBranch,
		baseBranch: details.baseBranch,
	};
}

/**
 * Plan the conflict check for one pull request from its provider's live read
 * ({@link readProjectPullRequest}): nothing can be keyed on a base it never learnt.
 */
async function planMergeabilityRecheck(
	input: MergeabilityRecheckInput,
): Promise<MergeabilityRecheckPlan> {
	const { project, provider, details } = await readProjectPullRequest(input);
	const prNumber = String(input.prNumber);
	const coalesceKey = conflictCheckCoalesceKey(project.repo, prNumber, details.baseBranch);
	const wouldRefuse =
		details.state === 'open'
			? null
			: {
					code: 'PRECONDITION_FAILED' as const,
					message: `Pull request #${input.prNumber} in ${input.repository} is closed, so there is no conflict to check.`,
				};
	return {
		projectId: project.id,
		repository: project.repo,
		prNumber: input.prNumber,
		pullRequest: {
			state: details.state,
			headSha: details.headSha,
			headBranch: details.headBranch,
			baseBranch: details.baseBranch,
			mergeable: details.mergeable,
		},
		baseBranch: details.baseBranch,
		coalesceKey,
		job: buildConflictCheckJob({
			providerId: provider.type,
			projectId: project.id,
			repo: project.repo,
			prNumber,
			baseBranch: details.baseBranch,
		}),
		wouldRefuse,
		intendedChanges: wouldRefuse
			? []
			: [
					`Supersede any conflict check still pending for #${input.prNumber} against ${details.baseBranch} (coalesce key ${coalesceKey}).`,
					`Schedule one conflict check for #${input.prNumber} against ${details.baseBranch}, due now — the check a merged sibling's fan-out schedules; it dispatches Resolve-conflicts when the pull request genuinely conflicts.`,
				],
	};
}

/**
 * What `runs.closeMergedWorkItem` would do for one pull request (issue #1351) — the
 * dry run of the operator MCP server's `work_item_close` tool: the pull request's
 * state, the work item behind it and its current status, and the refusal the real
 * call would answer with, in its own code and wording.
 */
export interface CloseMergedWorkItemPreview extends Omit<CloseMergedWorkItemPlan, 'refusal'> {
	wouldRefuse: { code: TRPCError['code']; message: string } | null;
}

const CLOSE_MERGED_WORK_ITEM_REFUSAL_CODES: Record<
	CloseMergedWorkItemRefusalReason,
	TRPCError['code']
> = {
	'not-merged': 'PRECONDITION_FAILED',
	'already-done': 'PRECONDITION_FAILED',
	'no-work-item': 'NOT_FOUND',
};

/**
 * Resolve the project scoped to `repository` and plan the close against its own PM
 * and SCM providers. A repository the project does not own reads as not found; a
 * provider read that fails is an internal failure, since "not merged" or "no work
 * item" must never be inferred from a read that did not happen.
 */
async function planWorkItemClose(
	input: CloseMergedWorkItemInput,
): Promise<{ preview: CloseMergedWorkItemPreview; plan: CloseMergedWorkItemPlan; pm: PMProvider }> {
	const record = await findProjectRecordByIdFromDb(input.projectId);
	if (!record || !findProjectRepository(record, input.repository)) {
		throw new TRPCError({
			code: 'NOT_FOUND',
			message: `Project "${input.projectId}" has no repository "${input.repository}".`,
		});
	}
	const project = scopeProjectToRepository(record, input.repository);
	const pm = requireProjectPMProvider(project);
	const scm = requireProjectSCMProvider(project);
	let plan: CloseMergedWorkItemPlan;
	try {
		plan = await planCloseMergedWorkItem({ project, pm, scm, prNumber: input.prNumber });
	} catch (error) {
		throw new TRPCError({
			code: 'INTERNAL_SERVER_ERROR',
			message: `Could not read pull request #${input.prNumber} in ${input.repository}, or the work item behind it: ${describeError(error)}`,
		});
	}
	const { refusal, ...facts } = plan;
	return {
		plan,
		pm,
		preview: {
			...facts,
			wouldRefuse: refusal
				? { code: CLOSE_MERGED_WORK_ITEM_REFUSAL_CODES[refusal.reason], message: refusal.message }
				: null,
		},
	};
}

async function resolveRunAttribution(run: {
	workerId: string | null;
	workerUserId: string | null;
	maintenanceMachine: string | null;
}): Promise<RunAttribution | null> {
	if (!run.workerId && !run.workerUserId && !run.maintenanceMachine) return null;
	try {
		const worker = run.workerId ? await getWorker(run.workerId) : undefined;
		const userId = run.workerUserId ?? worker?.ownerUserId ?? null;
		const user = userId ? await getUserById(userId) : undefined;
		return {
			workerId: run.workerId,
			workerName: worker?.displayName ?? run.maintenanceMachine ?? null,
			userId,
			userDisplayName: user?.displayName ?? null,
		};
	} catch (error) {
		logger.warn('runs.getById: attribution lookup failed; reporting ids without names', {
			workerId: run.workerId,
			workerUserId: run.workerUserId,
			error: describeError(error),
		});
		return {
			workerId: run.workerId,
			workerName: run.maintenanceMachine ?? null,
			userId: run.workerUserId,
			userDisplayName: null,
		};
	}
}

/**
 * The machine a run's preserved checkout is on, resolved to a display label
 * (issue #567) — the read side of `recovery.preservedWorkerId`, and of the
 * `abandonedWorkerId` an operator's "Reset & restart" leaves in its place.
 *
 * Exactly one of the two is reported, `preserved` taking precedence: a run either
 * still holds machine-local state or has given it up, never both at once.
 */
export interface RunPreservedWorker {
	state: 'preserved' | 'abandoned';
	workerId: string;
	/** Null when the worker row no longer resolves — the UI then falls back to the id. */
	workerName: string | null;
	/**
	 * Whether the run is *currently* blocked on that machine, rather than merely
	 * pinned to it. Read from the active dispatch's `preserved-worker` wait reason,
	 * because the two are genuinely different states and only one of them is the
	 * unbounded wait: an ordinary rate-limit deferral also preserves its checkout
	 * and records a machine, but its retry fires on a timer. Saying "this wait does
	 * not time out" about that one would be false, so the UI keys its copy on this
	 * rather than on the run's status.
	 */
	waiting: boolean;
	/**
	 * When the wait is the **bounded** one for a pinned machine that lost its
	 * transport under this run (issue #1141), the ISO instant SWARM stops waiting and
	 * fails the run — the same instant the worker enforces
	 * (`lostTransportPreservedWaitEndsAt`). `null` while not waiting, and for #567's
	 * unbounded wait, so "this wait does not time out" is said only when it is true.
	 */
	waitEndsAt: string | null;
}

/**
 * The machine whose late `succeeded` result settled this run after its transport
 * was lost (issue #1076) — the read side of `recovery.lateResultAcceptedFromWorkerId`,
 * resolved to a display label like {@link RunPreservedWorker}.
 */
export interface RunLateResultAccepted {
	workerId: string;
	/** Null when the worker row no longer resolves — the UI then falls back to the id. */
	workerName: string | null;
}

/** The stuck ticket a ticket-targeted Resolve problem run is about (issue #1428). */
export interface ResolveProblemTicketSubject {
	taskId: string;
	reason: 'stalled';
	/** ISO 8601 — when the ticket's slot opened. */
	slotOpenedAt: string;
}

/**
 * The stuck ticket a Resolve problem run is about, read from the run's own stored
 * job (`jobPayload.ticket`, issue #1425), or `null` for every run that is not a
 * ticket attempt — a run attempt on a failed run, every other phase, and a stored
 * payload that no longer parses.
 */
export function resolveProblemTicketOf(run: {
	phase: string;
	jobPayload: unknown;
}): ResolveProblemTicketSubject | null {
	if (run.phase !== 'resolve-problem' || !run.jobPayload) return null;
	const parsed = ResolveProblemJobSchema.safeParse(run.jobPayload);
	if (!parsed.success || !parsed.data.ticket) return null;
	const { taskId, reason, slotOpenedAt } = parsed.data.ticket;
	return { taskId, reason, slotOpenedAt };
}

/**
 * The base-branch repair of the shared-check-failure episode a report run belongs
 * to (issue #1493), read from the episode row and its repair task's runs
 * (`sharedCheckRepairOf`) — never from the board. `null` for every other run, for a
 * report written before its diagnosis named the episode, and when the read fails:
 * the detail page then shows the report without the repair line rather than
 * failing to load.
 */
export async function resolveSharedCheckRepair(run: {
	id: string;
	failureDiagnosis: { kind: string; episodeId?: string } | null;
}): Promise<SharedCheckRepair | null> {
	const episodeId =
		run.failureDiagnosis?.kind === 'shared-check-failure' ? run.failureDiagnosis.episodeId : null;
	if (!episodeId) return null;
	try {
		const record = (await readEpisodeRepairs([episodeId])).get(episodeId);
		return record ? sharedCheckRepairOf(record) : null;
	} catch (error) {
		logger.warn('runs.getById: shared check repair lookup failed; reporting none', {
			runId: run.id,
			episodeId,
			error: describeError(error),
		});
		return null;
	}
}

/**
 * Resolve the run's recorded late-result machine, or `null` for every run that was
 * not settled with a late result. A failed lookup degrades to a null name rather
 * than failing the page.
 */
async function resolveRunLateResultAccepted(run: {
	recovery: { lateResultAcceptedFromWorkerId?: string | null } | null;
}): Promise<RunLateResultAccepted | null> {
	const workerId = run.recovery?.lateResultAcceptedFromWorkerId ?? null;
	if (!workerId) return null;
	try {
		const worker = await getWorker(workerId);
		return { workerId, workerName: worker?.displayName ?? null };
	} catch (error) {
		logger.warn('runs.getById: late-result worker lookup failed; reporting the id without a name', {
			workerId,
			error: describeError(error),
		});
		return { workerId, workerName: null };
	}
}

/**
 * Resolve the run's recorded preserved/abandoned machine into a display label, or
 * `null` when it records neither (every run that never preserved a checkout, and
 * every row written before issue #567).
 *
 * This is what lets a run *say which machine it is waiting for*, to every viewer,
 * for as long as it waits — the wait is unbounded by design, so it must never read
 * as a wedged run. The one exception, a machine that lost its transport under this
 * run (issue #1141), is read off the waiting dispatch's own payload so the callout
 * can name when SWARM stops waiting. Resolved server-side like every other display
 * label here, and a failed lookup degrades to a null name (and to "not waiting",
 * the weaker claim) rather than throwing.
 */
async function resolveRunPreservedWorker(run: {
	id: string;
	recovery: {
		preservedWorkerId?: string | null;
		abandonedWorkerId?: string | null;
		transportLostWorkerIds?: string[] | null;
	} | null;
}): Promise<RunPreservedWorker | null> {
	const preserved = run.recovery?.preservedWorkerId ?? null;
	const abandoned = run.recovery?.abandonedWorkerId ?? null;
	const workerId = preserved ?? abandoned;
	if (!workerId) return null;
	const state = preserved ? 'preserved' : 'abandoned';
	try {
		const [worker, dispatch] = await Promise.all([
			getWorker(workerId),
			// Only a still-pinned run can be waiting on its pin; an abandoned record is
			// history and never queries the queue.
			preserved ? getActiveDispatchByRunId(run.id) : Promise.resolve(undefined),
		]);
		const waiting = dispatch?.waitReason === 'preserved-worker';
		const waitEndsAt = waiting
			? lostTransportPreservedWaitEndsAt(dispatch.jobPayload, run)
			: undefined;
		return {
			state,
			workerId,
			workerName: worker?.displayName ?? null,
			waiting,
			waitEndsAt: waitEndsAt?.toISOString() ?? null,
		};
	} catch (error) {
		logger.warn('runs.getById: preserved-worker lookup failed; reporting the id without a name', {
			workerId,
			error: describeError(error),
		});
		return { state, workerId, workerName: null, waiting: false, waitEndsAt: null };
	}
}

/**
 * Label a page of runs with the display name of the worker machine that
 * executed each one (issue #523) — the list-shaped counterpart to
 * {@link resolveRunAttribution}, which `getById` resolves for the detail view.
 * A run row records only the worker's id, and the dashboard must not have to
 * join a separate roster query to turn it into a machine name, so the name is
 * resolved here the same way every other server-resolved display label is.
 *
 * One batched read per page over the *distinct* recorded ids, so a full page
 * costs a single query rather than one per row. A run with no recorded worker
 * (unfederated, and every row predating the columns), a worker whose row no
 * longer resolves, and a failed lookup all yield `null`: the UI then shows no
 * machine at all rather than a stale or invented one.
 *
 * With one exception, and it is the whole reason the column exists: a maintenance
 * run falls back to the `maintenance_machine` name it recorded when it was asked
 * (issue #971). Retiring a machine nulls `worker_id` (`ON DELETE SET NULL`) and is
 * exactly when "what did that machine last do?" gets asked, so a run whose entire
 * subject is a machine must keep naming it. The live row still wins where it
 * resolves, so a rename shows through; the snapshot is the fallback, never the
 * override.
 */
async function withWorkerNames<
	T extends { workerId: string | null; maintenanceMachine: string | null },
>(rows: T[]): Promise<(T & { workerName: string | null })[]> {
	const ids = [...new Set(rows.map((row) => row.workerId).filter((id) => id !== null))];
	let names = new Map<string, string>();
	if (ids.length > 0) {
		try {
			names = new Map((await getWorkers(ids)).map((worker) => [worker.id, worker.displayName]));
		} catch (error) {
			logger.warn('runs.list: worker-name lookup failed; listing runs without machine names', {
				error: describeError(error),
			});
		}
	}
	return rows.map((row) => ({
		...row,
		workerName:
			(row.workerId ? (names.get(row.workerId) ?? null) : null) ?? row.maintenanceMachine ?? null,
	}));
}

/**
 * {@link listRunsFromDb}, with each row's executing machine named (issue #523) and
 * the review-cap facts resolved for the rows that can be a cap-spent approval stop
 * (issue #1378).
 */
async function listRunsWithWorkerNames(filter: ListRunsFilter) {
	const { data, total } = await listRunsFromDb(filter);
	return { data: await withReviewCapFacts(await withWorkerNames(data)), total };
}

/**
 * Whether a listed row could be the cap-spent approval stop the run-detail view
 * renders as "Manual action required" (issue #1038): a completed Review that
 * approved, whose merge automation then refused it. Exactly the rows the
 * dashboard's `isCapSpentApproval` can answer true for once `reviewCapSpent` is
 * known — every other row needs no ledger fact for its badge.
 */
function isCapSpentApprovalCandidate(run: {
	status: string;
	phase: string;
	reviewVerdict: string | null;
	reviewMergeOutcome: string | null;
	repository: string | null;
	prNumber: string | null;
	reviewOrdinal: number | null;
}): boolean {
	return (
		run.status === 'completed' &&
		run.phase === 'review' &&
		run.reviewVerdict === 'approve' &&
		run.reviewMergeOutcome === 'not-eligible' &&
		run.repository !== null &&
		run.prNumber !== null &&
		run.reviewOrdinal !== null
	);
}

/**
 * Resolves `reviewCapSpent` and `reviewCapStop` for the list rows that can be the
 * cap-spent approval stop (issue #1378), so the runs-list badge decides "Manual
 * action required" from the same two facts `runs.getById` hands the detail page —
 * computed by the same functions — and the two pages cannot disagree.
 *
 * Only {@link isCapSpentApprovalCandidate} rows are read, and only once per pull
 * request on the page: two runs of one pull request share the read. Every other
 * row is returned unchanged, with no new field. A failed read reports `null` for
 * both facts (the plain verdict badge), the same posture as the detail page.
 */
async function withReviewCapFacts<
	T extends Parameters<typeof readReviewCapSlots>[0] & {
		reviewVerdict: string | null;
		reviewMergeOutcome: string | null;
	},
>(
	rows: T[],
): Promise<(T & { reviewCapSpent?: boolean | null; reviewCapStop?: ReviewCapBound | null })[]> {
	const reads = new Map<string, Promise<PullRequestReviewSlot[] | null>>();
	return await Promise.all(
		rows.map(async (row) => {
			if (!isCapSpentApprovalCandidate(row)) return row;
			const key = JSON.stringify([row.projectId, row.repository, row.prNumber]);
			let read = reads.get(key);
			if (!read) {
				read = readReviewCapSlots(row, 'runs.list');
				reads.set(key, read);
			}
			const slots = await read;
			return {
				...row,
				reviewCapSpent: resolveReviewCapSpent(row, slots),
				reviewCapStop: resolveReviewCapStop(row, slots),
			};
		}),
	);
}

/**
 * The checkpoint-continuation budget that bounds this run's Tier 2 fallback —
 * the project's `pipeline.maxContinuations` ceiling (issue #504) and its
 * `pipeline.maxContinuationsWithoutProgress` stall limit (issue #1256), or the
 * coded defaults ({@link resolveMaxContinuations},
 * {@link resolveMaxContinuationsWithoutProgress}). Resolved server-side, so the
 * dashboard can show the spent `continuationCount` and the
 * `continuationNoProgressStreak` against their limits without re-declaring either
 * default in the web bundle where it would go stale.
 *
 * Only a row that actually carries a checkpoint has a budget worth reporting, so
 * every other run skips the project read entirely — the same shape
 * {@link resolveRunAttribution} uses for a run with no recorded worker. Both limits
 * are `null` when the project no longer resolves or the read throws, so the panel
 * shows the bare counts rather than fabricated limits.
 */
async function resolveContinuationBudget(run: {
	projectId: string;
	checkpoint: Checkpoint | null;
}): Promise<{
	maxContinuations: number | null;
	maxContinuationsWithoutProgress: number | null;
}> {
	const unknown = { maxContinuations: null, maxContinuationsWithoutProgress: null };
	if (!run.checkpoint) return unknown;
	try {
		const project = await getProjectByIdFromDb(run.projectId);
		if (!project) return unknown;
		return {
			maxContinuations: resolveMaxContinuations(project),
			maxContinuationsWithoutProgress: resolveMaxContinuationsWithoutProgress(project),
		};
	} catch (error) {
		logger.warn('runs.getById: continuation-budget lookup failed; reporting the count alone', {
			projectId: run.projectId,
			error: describeError(error),
		});
		return unknown;
	}
}

/**
 * An accepted operator request against a run that has not taken effect yet
 * (issue #561) — the durable, run-scoped answer to "is something outstanding?"
 * that the dashboard's Terminate / Reset & restart buttons need in order to
 * disable themselves and say what is being waited for.
 *
 * Both actions record their intent and return long before anything observable
 * happens (a cancellation waits for the worker to notice and unwind; a restart
 * waits for a worker to claim the replacement dispatch), so the mutation's own
 * `isPending` covers only the HTTP round-trip. Derived here from facts that
 * already exist and are already written at request time, so the state survives a
 * reload and is identical for every viewer of the run.
 */
export interface PendingRunRequest {
	action: 'terminate' | 'restart';
	/** ISO 8601 — when the request was recorded; null when only the bare marker exists. */
	requestedAt: string | null;
	/** ISO 8601 upper bound of the wait, when the run records one; null otherwise. */
	waitUntil: string | null;
}

/**
 * The accepted-but-not-yet-effective request outstanding against `run`, or
 * `null` when there is none (issue #561). Derived, never stored — the two
 * durable facts it reads are written by the request paths themselves:
 *
 *  - **terminate**, for a `running` run: the run-id-keyed Redis cancellation
 *    marker `runs.terminate` writes ({@link requestRunCancellation}). Gating on
 *    `running` is what clears the pending state when the worker settles the row,
 *    even if a stale marker outlives it, and keeps a phantom wait off the two
 *    retry-pending statuses that `terminate` settles synchronously.
 *  - **restart**, for a run that is not running: its active dispatch, when that
 *    dispatch is still *waiting* and was opened as a `manual-retry` — the wait
 *    reason `resetRun`/`retryNow` record and nothing automatic does. Narrowing
 *    to {@link WAITING_DISPATCH_STATES} clears the pending state as soon as a
 *    worker claims the restart; the wait-reason check is what keeps an ordinary
 *    `deferred` run's scheduled auto-retry from reading as an operator request
 *    and permanently disabling the button meant to unwedge it.
 *
 * Only the status that can have one issues a read, so a `completed` run's poll
 * costs nothing extra. Fails soft to `null`: a Redis or dispatch read that
 * throws must show the run without a fabricated wait, never fail the page.
 */
async function resolvePendingRunRequest(run: {
	id: string;
	status: string;
	startedAt: Date;
	timeoutMs: number | null;
}): Promise<PendingRunRequest | null> {
	try {
		if (run.status === 'running') {
			if (!(await isRunCancellationRequested(run.id))) return null;
			const origin = await getRunCancellationOrigin(run.id);
			// The run's own agent timeout is the bound the operator can see. It is an
			// outer bound, not the settle instant — the control plane adds its own
			// result-wait margin on the transport path — and a run without one
			// reports no bound rather than a guessed one.
			const waitUntil =
				run.timeoutMs && run.timeoutMs > 0
					? new Date(run.startedAt.getTime() + run.timeoutMs).toISOString()
					: null;
			return {
				action: 'terminate',
				requestedAt: origin?.requestedAt ?? null,
				waitUntil,
			};
		}
		if (run.status === 'completed') return null;
		const dispatch = await getActiveDispatchByRunId(run.id);
		if (!dispatch || dispatch.waitReason !== 'manual-retry') return null;
		if (!(WAITING_DISPATCH_STATES as readonly string[]).includes(dispatch.state)) return null;
		return {
			action: 'restart',
			requestedAt: dispatch.updatedAt.toISOString(),
			waitUntil: null,
		};
	} catch (error) {
		logger.warn('runs.getById: pending-request lookup failed; reporting no outstanding request', {
			runId: run.id,
			error: describeError(error),
		});
		return null;
	}
}

/**
 * Whether a `deferred` run still has something that will fire its retry
 * (issue #1017) — `null` for every other status, which has no scheduled retry to
 * describe.
 *
 * A deferred run's `nextRetryAt` records *when* its attempt was meant to land; it
 * is never cleared when the attempt behind it dies. So a run whose dispatch settled
 * terminally — the lease-expiry sweep reaping an abandoned claim is the way this
 * happens — keeps a timestamp that reads as "waiting", while in fact nothing is
 * queued and the row will not move until an operator moves it. The dispatch table
 * is the only place that distinction exists, so the detail view is told the answer
 * rather than left to infer it from a time in the past.
 *
 * One deferred run is backed by a dispatch that does not name it (issue #1049): a
 * retried Review — or Respond-to-CI — whose trigger deferred to its own coalesced
 * recheck. That recheck carries no `runId` by design and re-adopts the run once it
 * dispatches, so it is found by the coalesce key the handler scheduled it under,
 * rebuilt from the run's own stored event ({@link awaitsReviewRecheck}).
 *
 * Its own read, and its own soft failure: a dispatch read that throws must show the
 * run as it always did (the scheduled-retry callout) rather than claim, wrongly,
 * that nothing is coming.
 */
async function resolveRetryScheduled(run: RunRow): Promise<boolean | null> {
	if (run.status !== 'deferred') return null;
	try {
		if ((await getActiveDispatchByRunId(run.id)) !== undefined) return true;
		return await awaitsReviewRecheck(run);
	} catch (error) {
		logger.warn('runs.getById: retry-schedule lookup failed; reporting no verdict', {
			runId: run.id,
			error: describeError(error),
		});
		return null;
	}
}

/**
 * The single ledger read both cap facts above are resolved from, with the cost
 * gate and the failure posture they describe: `null` — and no read at all — for
 * every run the question does not apply to, and `null` rather than a throw when
 * the read fails, so a detail page shows one callout fewer instead of failing to
 * load.
 */
async function readReviewCapSlots(
	run: {
		id: string;
		projectId: string;
		repository: string | null;
		prNumber: string | null;
		status: string;
		phase: string;
		reviewOrdinal: number | null;
	},
	source = 'runs.getById',
): Promise<PullRequestReviewSlot[] | null> {
	if (run.status !== 'completed' || run.phase !== 'review') return null;
	if (!run.repository || !run.prNumber || run.reviewOrdinal === null) return null;
	try {
		return await listActiveReviewSlotsForPullRequest(run.projectId, run.repository, run.prNumber);
	} catch (error) {
		logger.warn(`${source}: review-ledger lookup failed; reporting no verdict`, {
			runId: run.id,
			error: describeError(error),
		});
		return null;
	}
}

/**
 * Whether an operator's cap-override grant is recorded on this run's pull request
 * and nothing has spent it yet, with this run still holding the last submitted
 * verdict (issue #1040) — the window between "Force re-review" writing the grant
 * and the Review it pays for reserving its slot.
 *
 * Deliberately a second field rather than a clause inside
 * {@link resolveReviewCapSpent}: that one goes `false` the instant a grant exists,
 * which is the right answer to *its* question (issue #511 — an operator has acted,
 * so the pull request is not waiting on a person) but collapses this window into
 * "nothing to see here". The run-detail callout that hosts the force button is
 * gated on that fact, so without this field the callout unmounts itself on its own
 * success and takes the mutation's report with it before the operator can read it.
 *
 * The in-flight clause is {@link resolveReviewCapSpent}'s, for the same reason: once
 * the granted Review has taken its slot, SWARM is visibly working on the pull
 * request and the callout retires (issue #1038 review pass 1). Between the two, the
 * grant is the only trace of the operator's click, and this is what carries it.
 *
 * Same cost gate and same failure posture as its sibling — it reuses that read's
 * own slots rather than making a second one.
 */
function resolveReviewCapOverrideOutstanding(
	run: { reviewOrdinal: number | null },
	slots: readonly PullRequestReviewSlot[] | null,
): boolean | null {
	if (!slots) return null;
	return (
		hasSubmittedEveryPermittedVerdict(slots) &&
		isLastPermittedVerdict(slots, run.reviewOrdinal) &&
		hasOutstandingCapOverride(slots) &&
		!hasReviewInFlightAbove(slots, run.reviewOrdinal)
	);
}

/**
 * Which of the two review bounds stopped this run's pull request (issue #1080):
 * `verdict-cap` when every permitted counted verdict was submitted, and
 * `superseded-bound` when the head kept moving out from under its approvals —
 * the same stop for very different reasons, so the run-detail callout names it.
 *
 * Answered on exactly the terms the cap callout is shown on — the union of
 * {@link resolveReviewCapSpent} and {@link resolveReviewCapOverrideOutstanding},
 * whatever an operator has since granted — so the callout keeps naming its stop
 * through its own Force re-review. The bound itself is the ledger module's
 * ({@link reviewCapBoundReached}), never re-counted here, and it reuses the same
 * read as its siblings. `null` when the pull request is not stopped as seen from
 * this run.
 */
function resolveReviewCapStop(
	run: { reviewOrdinal: number | null },
	slots: readonly PullRequestReviewSlot[] | null,
): ReviewCapBound | null {
	if (!slots) return null;
	if (!isLastPermittedVerdict(slots, run.reviewOrdinal)) return null;
	if (hasReviewInFlightAbove(slots, run.reviewOrdinal)) return null;
	return reviewCapBoundReached(slots);
}

/** `runs.prStatus`'s input: one pull request of one project (issue #1342). */
export const PullRequestStatusInputSchema = z.object({
	projectId: z.string().min(1),
	repository: z.string().min(1),
	prNumber: z.number().int().positive(),
});

/**
 * `runs.recheckMergeability`'s input — one pull request of one project, exactly as
 * `runs.prStatus` names it.
 */
export const MergeabilityRecheckInputSchema = PullRequestStatusInputSchema;
export type PullRequestStatusInput = z.infer<typeof PullRequestStatusInputSchema>;

/** `runs.prLiveState`'s input — one pull request of one project (issue #1441). */
export const PullRequestLiveStateInputSchema = PullRequestStatusInputSchema;
export type PullRequestLiveStateInput = z.infer<typeof PullRequestLiveStateInputSchema>;
export type MergeabilityRecheckInput = z.infer<typeof MergeabilityRecheckInputSchema>;

/** `runs.closeMergedWorkItem`'s input — one pull request of one project (issue #1351). */
export const CloseMergedWorkItemInputSchema = PullRequestStatusInputSchema;
export type CloseMergedWorkItemInput = z.infer<typeof CloseMergedWorkItemInputSchema>;

/** `runs.consistencyCheck`'s input: one project, and how far back to look (issue #1344). */
export const ConsistencyCheckInputSchema = z.object({
	projectId: z.string().min(1),
	windowHours: z
		.number()
		.int()
		.positive()
		.max(MAX_CONSISTENCY_WINDOW_HOURS)
		.default(DEFAULT_CONSISTENCY_WINDOW_HOURS),
});

/** `runs.wakeDependencyWaits`' and its preview's input: one project (issue #1347). */
export const DependencyWaitsInputSchema = z.object({ projectId: z.string().min(1) });

/**
 * One dispatch waiting on the dependency gate (issue #1347), as
 * `runs.previewDependencyWake` lists it and `runs.wakeDependencyWaits` reports it
 * woken — the row's identity and wait, never its job payload.
 */
export interface DependencyWaitSummary {
	dispatchId: string;
	phase: string | null;
	repository: string | null;
	taskId: string | null;
	prNumber: string | null;
	/** The run its attempts execute against, once one exists. */
	runId: string | null;
	/** Deferred-retry attempts so far. */
	attempt: number;
	/** When its delayed re-check is due — or, once woken, now. */
	availableAt: string;
}

function toDependencyWaitSummary(row: DispatchRow): DependencyWaitSummary {
	return {
		dispatchId: row.id,
		phase: row.phase,
		repository: row.repository,
		taskId: row.taskId,
		prNumber: row.prNumber,
		runId: row.runId,
		attempt: row.attempt,
		availableAt: row.availableAt.toISOString(),
	};
}

/** What waking a project's dependency waits did (issue #1347). */
export interface DependencyWakeResult {
	projectId: string;
	woken: number;
	dispatches: DependencyWaitSummary[];
}

/**
 * The project a dependency-wait procedure names, `member`-gated (issue #1347):
 * waking dispatches drives runs, and the existence check keeps an instance
 * administrator's typo from reading as "nothing to wake".
 */
async function requireWakeableProject(user: SwarmUser, projectId: string): Promise<void> {
	await assertProjectAccess(user, projectId, 'member');
	const project = await getProjectByIdFromDb(projectId);
	if (!project) {
		throw new TRPCError({ code: 'NOT_FOUND', message: 'Project not found.' });
	}
}

/**
 * One pull request's automation state as SWARM's own records hold it (issue
 * #1342) — the merge-automation outcome on its latest completed Review run and
 * its review-verdict ledger, with no provider call.
 */
export interface PullRequestStatus {
	/** The latest completed Review run of this pull request, or `null` when it has none. */
	lastReviewRunId: string | null;
	/** That run's verdict (`approve`/`request-changes`/…), or `null`. */
	lastReviewVerdict: string | null;
	/** The head SHA of the pull request's latest submitted verdict in the ledger, or `null`. */
	lastReviewedHeadSha: string | null;
	/**
	 * The merge-automation outcome recorded on that run (`runs.review_merge_outcome`):
	 * `merged`, `not-ready`, `not-eligible`, `policy-blocked`, `unsupported`,
	 * `provider-error`, `retry-exhausted` or `provider-error-exhausted` — `null` when
	 * the run did not approve or merge automation is off.
	 */
	mergeOutcome: string | null;
	/**
	 * The human-readable detail written with {@link mergeOutcome} — or, while
	 * {@link waitingOnOperator}, the review-cap stop naming its bound (issue #1447).
	 * A capped pull request's last refusal describes a head SWARM will not act on
	 * again by itself ("it merges this head once they pass"), so it is not shown as
	 * the current state; it stays readable as {@link lastMergeRefusalMessage}.
	 */
	mergeOutcomeMessage: string | null;
	/** The detail recorded with {@link mergeOutcome}, verbatim, whatever the cap says. */
	lastMergeRefusalMessage: string | null;
	/**
	 * Whether a review cap has stopped this pull request and only an operator can
	 * move it (issue #1447): a bound is reached, no Force re-review grant is
	 * outstanding, no Review is in flight above the last verdict, and the last
	 * Review run did not merge it.
	 */
	waitingOnOperator: boolean;
	/** Submitted verdicts counted toward {@link verdictCap} (superseded ones excluded). */
	verdictCount: number;
	verdictCap: number;
	/** Submitted approvals superseded by a head change, counted toward {@link supersededCap}. */
	supersededCount: number;
	supersededCap: number;
	/** Whether either bound is reached, whatever an operator has since granted. */
	capReached: boolean;
	/** Which bound is reached — `verdict-cap` first when both are — or `null`. */
	capBound: ReviewCapBound | null;
	/** Whether an operator's Force re-review grant is recorded and not yet spent. */
	overrideOutstanding: boolean;
}

/**
 * The head SHA of a ledger's latest submitted verdict. A superseded slot frees its
 * ordinal (issue #1079), so the replacement that reused it ties with it: the one
 * that is *not* superseded is the later review.
 */
function latestSubmittedHeadSha(slots: readonly PullRequestReviewSlot[]): string | null {
	let latest: PullRequestReviewSlot | null = null;
	for (const slot of slots) {
		if (slot.state !== 'submitted') continue;
		if (
			!latest ||
			slot.ordinal > latest.ordinal ||
			(slot.ordinal === latest.ordinal && latest.superseded && !slot.superseded)
		) {
			latest = slot;
		}
	}
	return latest?.headSha ?? null;
}

/**
 * Assemble {@link PullRequestStatus} from the two reads it is made of. The cap facts
 * come from the ledger module's own predicates, never re-derived here, so this
 * answer cannot drift from the reservation that enforces them.
 */
function toPullRequestStatus(
	run: RunRow | undefined,
	slots: readonly PullRequestReviewSlot[],
): PullRequestStatus {
	const submitted = slots.filter((slot) => slot.state === 'submitted');
	const verdictCount = submitted.filter((slot) => !slot.superseded).length;
	const supersededCount = submitted.filter((slot) => slot.superseded).length;
	const capBound = reviewCapBoundReached(slots);
	const overrideOutstanding = hasOutstandingCapOverride(slots);
	const storedMessage = run?.reviewMergeMessage ?? null;
	const lastVerdictOrdinal = submitted.length
		? Math.max(...submitted.map((slot) => slot.ordinal))
		: null;
	const waitingOnOperator =
		capBound !== null &&
		!overrideOutstanding &&
		!hasReviewInFlightAbove(slots, lastVerdictOrdinal) &&
		run?.reviewMergeOutcome !== 'merged';
	return {
		lastReviewRunId: run?.id ?? null,
		lastReviewVerdict: run?.reviewVerdict ?? null,
		lastReviewedHeadSha: latestSubmittedHeadSha(slots),
		mergeOutcome: run?.reviewMergeOutcome ?? null,
		mergeOutcomeMessage:
			waitingOnOperator && capBound
				? reviewCapStopMessage(capBound, { verdictCount, supersededCount })
				: storedMessage,
		lastMergeRefusalMessage: storedMessage,
		waitingOnOperator,
		verdictCount,
		verdictCap: REVIEW_VERDICT_CAP,
		supersededCount,
		supersededCap: REVIEW_SUPERSEDED_CAP,
		capReached: hasSubmittedEveryPermittedVerdict(slots),
		capBound,
		overrideOutstanding,
	};
}

/**
 * The stop a capped pull request reports in place of its last merge refusal
 * (issue #1447), naming the bound with the counts the same answer carries.
 */
function reviewCapStopMessage(
	bound: ReviewCapBound,
	counts: { verdictCount: number; supersededCount: number },
): string {
	const reason =
		bound === 'verdict-cap'
			? `verdict-cap: ${counts.verdictCount}/${REVIEW_VERDICT_CAP} counted verdicts`
			: `superseded-bound: ${counts.supersededCount}/${REVIEW_SUPERSEDED_CAP} approvals superseded by a head change`;
	return `Stopped by the review cap (${reason}) — waiting on the operator (Force re-review).`;
}

/**
 * Narrow the stored dismissal rows onto the read model's own input shape (issue
 * #880). `stalled_dismissals.unit` is `text` — the enum lives in
 * `ItemLivenessUnitKindSchema`, not in Postgres — so a row naming a kind this build
 * does not know is dropped rather than handed on: it can only ever *suppress* a
 * row, and suppressing on an unreadable key is worse than reporting the unit.
 */
function toLivenessDismissals(
	rows: readonly {
		projectId: string;
		repository: string;
		unit: string;
		reference: string;
		lastActivityAt: Date;
	}[],
): ItemLivenessDismissal[] {
	const dismissals: ItemLivenessDismissal[] = [];
	for (const row of rows) {
		const unit = ItemLivenessUnitKindSchema.safeParse(row.unit);
		if (!unit.success) continue;
		dismissals.push({ ...row, unit: unit.data });
	}
	return dismissals;
}

/**
 * A per-project, memoized lookup of the project's own pull-request URL grammar
 * (`SCMProvider.pullRequestUrl`), or `null` — logged once per project — when the
 * project resolves no runtime-ready provider. Shared by `runs.stalled` and `runs.wip`,
 * which both link pull requests without assembling a URL of their own.
 */
function pullRequestUrlResolver(
	projects: Map<string, ProjectConfig>,
	view: string,
): (projectId: string) => SCMProvider['pullRequestUrl'] | null {
	const urlForProject = new Map<string, SCMProvider['pullRequestUrl'] | null>();
	return (projectId) => {
		const cached = urlForProject.get(projectId);
		if (cached !== undefined) return cached;
		const project = projects.get(projectId);
		let resolved: SCMProvider['pullRequestUrl'] | null = null;
		if (project) {
			try {
				const provider = requireProjectSCMProvider(project);
				resolved = provider.pullRequestUrl.bind(provider);
			} catch (error) {
				logger.warn(
					`${view}: no source-control provider resolved; listing that project’s pull requests unlinked`,
					{ projectId, error: describeError(error) },
				);
			}
		}
		urlForProject.set(projectId, resolved);
		return resolved;
	};
}

/**
 * Fill each `pull-request` stalled row's `prUrl` with the **provider's own** web
 * URL for that pull request, so the dashboard links a stalled PR out without
 * assembling a URL of its own — which is how a GitLab or Bitbucket project's rows
 * ended up pointing at `github.com`.
 *
 * The repository is the row's own (issue #683), not `project.repo`: a project may
 * span several repositories, and the stalled row already records which one the run
 * acted on. The lookup is a registry lookup on `project.scm`
 * (`requireProjectSCMProvider`) and the method it calls is pure, so this adds no
 * request and no per-row I/O to a procedure that deliberately touches nothing but
 * Postgres.
 *
 * A project that resolves no runtime-ready provider — unregistered id, or an
 * unmigrated project naming no `scm` — leaves `prUrl` unset and is logged once per
 * project rather than throwing: the stalled view's job is to report work nobody is
 * looking at, and losing the whole report over one project's configuration would
 * hide exactly the rows an operator needs.
 */
function withPullRequestUrls(
	items: StalledItem[],
	projects: Map<string, ProjectConfig>,
): StalledItem[] {
	const resolve = pullRequestUrlResolver(projects, 'runs.stalled');
	return items.map((item) => {
		if (item.unit !== 'pull-request' || !item.prNumber) return item;
		const pullRequestUrl = resolve(item.projectId);
		if (!pullRequestUrl) return item;
		return { ...item, prUrl: pullRequestUrl(item.repository, item.prNumber) };
	});
}

/**
 * The `runs.wip` read model (issue #1192) for `projectIds` (every project when
 * absent) — `loadWipUsageEntries` (`../../dispatch/wip-usage-loader.ts`, shared with
 * Resolve problem's sweep since issue #1425) — with each holder's pull request linked
 * in its project's own provider grammar. Postgres only, like `runs.stalled`.
 */
async function loadWipUsage(
	records: ProjectRecord[],
	projectIds?: string[],
): Promise<WipUsageEntry[]> {
	const entries = await loadWipUsageEntries(records, projectIds);
	if (entries.length === 0) return entries;
	const resolve = pullRequestUrlResolver(
		new Map(records.map((record) => [record.id, scopeProjectToRepository(record)])),
		'runs.wip',
	);
	const linked = entries.map((entry) => ({
		...entry,
		tickets: entry.tickets.map((ticket) => {
			const pullRequestUrl = ticket.prNumber ? resolve(entry.projectId) : null;
			return pullRequestUrl && ticket.prNumber
				? { ...ticket, prUrl: pullRequestUrl(entry.repository, ticket.prNumber) }
				: ticket;
		}),
	}));
	return await withSharedCheckRepairs(linked);
}

/**
 * Fold the base-branch repair (issue #1493) onto each `waiting-on-operator` holder
 * whose latest run is a shared check failure's report, so the panel's reason says a
 * repair is under way rather than only that a run failed. Two reads for the whole
 * panel, made only when it holds a waiting holder; best-effort — a failed read
 * leaves the entries as they were.
 */
async function withSharedCheckRepairs(entries: WipUsageEntry[]): Promise<WipUsageEntry[]> {
	const runIds = entries.flatMap((entry) =>
		entry.tickets.flatMap((ticket) =>
			ticket.state === 'waiting-on-operator' && ticket.latestRunId ? [ticket.latestRunId] : [],
		),
	);
	if (runIds.length === 0) return entries;
	try {
		const episodeByRun = await listSharedCheckReportEpisodeIds(runIds);
		if (episodeByRun.size === 0) return entries;
		const repairs = await readEpisodeRepairs([...new Set(episodeByRun.values())]);
		return entries.map((entry) => ({
			...entry,
			tickets: entry.tickets.map((ticket) => {
				const episodeId = ticket.latestRunId ? episodeByRun.get(ticket.latestRunId) : undefined;
				const record = episodeId ? repairs.get(episodeId) : undefined;
				return record && ticket.state === 'waiting-on-operator'
					? { ...ticket, sharedCheckRepair: sharedCheckRepairOf(record) }
					: ticket;
			}),
		}));
	} catch (error) {
		logger.warn('runs.wip: shared check repair lookup failed; listing holders without it', {
			error: describeError(error),
		});
		return entries;
	}
}

/**
 * Name each `wip-limit` row's repository's `in flight / limit` (issue #1192), so the
 * Queue says how full the repository it waits on is. One slot read, made only when
 * the page holds such a row; best-effort — a failed read leaves the rows as they were.
 */
async function withQueuedWipUsage(
	items: QueuedRun[],
	loadRecords: () => Promise<ProjectRecord[]>,
): Promise<QueuedRun[]> {
	const waiting = items.filter((item) => item.waitReason === 'wip-limit' && item.repo);
	if (waiting.length === 0) return items;
	try {
		const projectIds = [...new Set(waiting.map((item) => item.projectId))];
		const [slots, records] = await Promise.all([listWipSlots(projectIds), loadRecords()]);
		const limitFor = wipLimitFrom(new Map(records.map((record) => [record.id, record])));
		return items.map((item) => {
			if (item.waitReason !== 'wip-limit' || !item.repo) return item;
			const inFlight = slots.filter(
				(slot) => slot.projectId === item.projectId && slot.repository === item.repo,
			).length;
			return { ...item, wipUsage: { inFlight, limit: limitFor(item.projectId, item.repo) } };
		});
	} catch (error) {
		logger.debug('runs.queued: WIP usage lookup failed; listing wip-limit rows without it', {
			error: describeError(error),
		});
		return items;
	}
}

/**
 * The run reads the dashboard's run list and run detail screens make — and the
 * only part of {@link runsRouter} the operator API carries (issue #1182, see
 * `../operator-router.ts`). Held as one record so both routers mount the very same
 * procedure objects. Nothing here writes.
 */
const runReadProcedures = {
	// Paginated, filtered list; returns { data, total } from the repo, each row
	// widened with the additive, server-resolved `workerName` naming the machine
	// that executed it (issue #523 — see `withWorkerNames`), and — on the rows that
	// can be a cap-spent approval stop only — `reviewCapSpent`/`reviewCapStop` from
	// the pull request's review ledger (issue #1378 — see `withReviewCapFacts`).
	// Both are resolved only after the access check below, so a non-member never
	// triggers an identity or ledger read.
	// Project-scoped (#281 task 4): an explicit `projectId` filter requires read
	// access to that project, so a non-member never sees another project's runs.
	// Without one this is the cross-project list behind the global /runs screen,
	// open to **every** signed-in user since issue #821 and bounded to what each
	// one may see: an instance administrator reads the whole installation
	// unfiltered (`accessibleProjectScope` → `null`), and anyone else reads only
	// the projects they are a member of. A user who belongs to no project gets an
	// empty page rather than a denial — an empty scope would otherwise widen the
	// query back to every project, so it short-circuits without querying at all.
	// The optional `since` window (issue #1182) and the filters and ordering issue
	// #1339 added narrow or order the set within that scope; none of them widens it.
	list: authedProcedure.input(ListRunsInputSchema).query(async ({ ctx, input }) => {
		const filter = toListRunsFilter(input);
		if (filter.projectId) {
			await assertProjectAccess(ctx.user, filter.projectId, 'contributor');
			return await listRunsWithWorkerNames(filter);
		}
		const scope = await accessibleProjectScope(ctx.user);
		if (scope === null) return await listRunsWithWorkerNames(filter);
		if (scope.length === 0) return { data: [], total: 0 };
		return await listRunsWithWorkerNames({ ...filter, projectIds: scope });
	}),

	// Single run by id; NOT_FOUND when unknown or when the caller is not a member
	// of the run's project (existence hidden with identical run-not-found message).
	// The row is returned as-is — including the persisted Tier 2 `checkpoint` and
	// `continuationCount` (issue #503) the detail page's checkpoint panel renders —
	// plus five additive, server-resolved fields: an `attribution` object resolving
	// the recorded worker/user to display labels (issue #446), the
	// `maxContinuations` ceiling that count reads against (issue #504) together
	// with the `maxContinuationsWithoutProgress` stall limit the row's
	// `continuationNoProgressStreak` reads against (issue #1256), the
	// `pendingRequest` naming an accepted Terminate/Reset request that hasn't taken
	// effect yet (issue #561 — the Redis cancellation marker for a `running` run, the
	// run's waiting `manual-retry` dispatch otherwise), the `preservedWorker`
	// naming the machine that holds (or has had discarded) this run's preserved
	// checkout (issue #567), and `retryScheduled`, which tells a `deferred` run's
	// callout whether its `nextRetryAt` is still backed by a dispatch (issue #1017).
	// All five are looked up only after the access check, so a non-member never
	// triggers an identity, project, or queue read. So is `lateResultAccepted`, naming
	// the machine whose late result settled the run after its transport was lost
	// (issue #1076).
	getById: authedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.id);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.id}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'contributor',
				`Run with ID "${input.id}" not found`,
			);
			// One ledger read, three facts: the cap stop itself, the window in which an
			// operator has already forced its continuation (issue #1040), and which of the
			// two bounds made the stop (issue #1080).
			const reviewCapSlots = await readReviewCapSlots(run);
			return {
				...run,
				attribution: await resolveRunAttribution(run),
				...(await resolveContinuationBudget(run)),
				pendingRequest: await resolvePendingRunRequest(run),
				preservedWorker: await resolveRunPreservedWorker(run),
				retryScheduled: await resolveRetryScheduled(run),
				lateResultAccepted: await resolveRunLateResultAccepted(run),
				reviewCapSpent: resolveReviewCapSpent(run, reviewCapSlots),
				reviewCapOverrideOutstanding: resolveReviewCapOverrideOutstanding(run, reviewCapSlots),
				reviewCapStop: resolveReviewCapStop(run, reviewCapSlots),
				// The Resolve problem attempts made on this run (issue #1395); the run's own
				// `resolvesRunId` names the failed run (or a ticket attempt's anchor) when it
				// is one of them.
				resolveProblemAttempts: await listResolveProblemAttempts(run.id),
				// A ticket attempt's stuck ticket (issue #1428), from its own stored job.
				resolveProblemTicket: resolveProblemTicketOf(run),
				// A shared check failure report's base-branch repair (issue #1493).
				sharedCheckRepair: await resolveSharedCheckRepair(run),
			};
		}),

	// Captured stdout/stderr for a run; null when the run stored no logs (a run
	// that succeeded, or failed before its output was captured) — not an error.
	// Needs read access to the run's project (its output can contain sensitive
	// detail), so the run is resolved first to find that project.
	getLogs: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'contributor',
				`Run with ID "${input.runId}" not found`,
			);
			return (await getRunLogsFromDb(input.runId)) ?? null;
		}),

	// Each event names the attempt that produced it (issue #1400); `attemptId` narrows
	// the page to one attempt's output.
	getOutput: authedProcedure
		.input(
			z.object({
				runId: z.string().min(1),
				after: z.number().int().nonnegative().default(0),
				attemptId: z.string().uuid().optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'contributor',
				`Run with ID "${input.runId}" not found`,
			);
			return await getRunOutputEvents(input.runId, input.after, input.attemptId);
		}),
};

/**
 * The read-only slice of {@link runsRouter} the operator API mounts (issue #1182):
 * the same procedure objects, so authorization cannot diverge between the two
 * surfaces. Nothing here writes.
 */
export const runsReadRouter = router(runReadProcedures);

export const runsRouter = router({
	...runReadProcedures,

	// The run's attempt history (issue #1400): every execution attempt in order, with
	// its worker, CLI/model, start and end, outcome and error, what started it (the
	// pipeline, a Reset & restart or a Retry now) and how much output it stored. The
	// run row itself only ever describes the latest attempt. Mounted here rather than
	// in the operator API's read slice, which stays exactly what `swarm run` reads.
	getAttempts: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'contributor',
				`Run with ID "${input.runId}" not found`,
			);
			return await readRunAttempts(input.runId);
		}),

	// One pull request's automation state (issue #1342) — the operator MCP server's
	// `pr_status` tool (`src/mcp/tools/pull-requests.ts`). Answered from SWARM's own
	// records alone: the merge-automation outcome on the pull request's latest
	// completed Review run, and its review-verdict ledger read through the same
	// predicates `getById`'s cap fields use. No provider call, so it says what SWARM
	// recorded, never the pull request's live mergeability.
	//
	// Gated like every project-scoped run read: a non-member gets the same
	// existence-hiding `NOT_FOUND` an unknown project does, before anything is read.
	// Deliberately not in `runReadProcedures`, so the operator API's tRPC surface
	// does not grow with it.
	prStatus: authedProcedure
		.input(PullRequestStatusInputSchema)
		.query(async ({ ctx, input }): Promise<PullRequestStatus> => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			const prNumber = String(input.prNumber);
			const [run, slots] = await Promise.all([
				getLatestCompletedReviewRunForPullRequest(input.projectId, input.repository, prNumber),
				listActiveReviewSlotsForPullRequest(input.projectId, input.repository, prNumber),
			]);
			return toPullRequestStatus(run, slots);
		}),

	// One pull request's live state from the project's own source-control provider
	// (issue #1441) — the operator MCP server's `pr_live_state` tool, which a Resolve
	// problem agent reads to see a merge, close or push made outside SWARM. Read-only.
	//
	// Gated like `prStatus`, and like it deliberately not in `runReadProcedures`.
	prLiveState: authedProcedure
		.input(PullRequestLiveStateInputSchema)
		.query(async ({ ctx, input }): Promise<PullRequestLiveState> => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			return readPullRequestLiveState(input);
		}),

	// The stuck states SWARM will not leave by itself (issue #1344) — the operator
	// MCP server's `consistency_check` tool (`src/mcp/tools/consistency.ts`): pull
	// requests merge automation merged whose work item is still open, and dependency
	// waits whose blockers are all done. Read-only; the board is asked only through
	// the project's `PMProvider`, one card at a time (`src/dispatch/consistency-check.ts`).
	//
	// Gated like `prStatus`, and like it deliberately not in `runReadProcedures`.
	consistencyCheck: authedProcedure
		.input(ConsistencyCheckInputSchema)
		.query(async ({ ctx, input }): Promise<ConsistencyCheckResult> => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			const project = await getProjectByIdFromDb(input.projectId);
			if (!project) {
				throw new TRPCError({ code: 'NOT_FOUND', message: 'Project not found.' });
			}
			return runConsistencyCheck(project, requireProjectPMProvider(project), input.windowHours);
		}),

	// Every canonical waiting dispatch (pending / event-blocked /
	// retry-scheduled) — the durable queue read model (issues #234, #284), never
	// a BullMQ snapshot, so nothing pending can be invisible here. No pagination:
	// the pending set is small and bounded by worker throughput. A chosen
	// `projectId` needs read access, exactly like `list`; the unscoped,
	// installation-wide queue remains an instance administrator's view (issue
	// #647) and was deliberately left there when issue #821 opened the unscoped
	// `list` to every member — the queue is an operator's dispatch view, and
	// giving it the same membership scoping is its own change.
	//
	// Returns the two-part {@link QueuedRunsPage}: the queue itself, and the board
	// dispatches the enrichment's own board read proved cannot start a phase
	// (issue #570), reported separately instead of listed as pending work.
	queued: authedProcedure
		.input(z.object({ projectId: z.string().min(1).optional() }).optional())
		.query(async ({ ctx, input }): Promise<QueuedRunsPage> => {
			if (input?.projectId) {
				await assertProjectAccess(ctx.user, input.projectId, 'contributor');
				const projectId = input.projectId;
				return partitionQueuedRuns(
					await withQueuedWipUsage(
						await enrichQueuedWorkItems(toQueuedRuns(await listWaitingDispatches(projectId))),
						async () => {
							const record = await findProjectRecordByIdFromDb(projectId);
							return record ? [record] : [];
						},
					),
				);
			}
			assertInstanceAdmin(ctx.user, 'queue');
			const dispatches = await listWaitingDispatches(input?.projectId);
			return partitionQueuedRuns(
				await withQueuedWipUsage(
					await enrichQueuedWorkItems(toQueuedRuns(dispatches)),
					listAllProjectRecordsFromDb,
				),
			);
		}),

	// The item-centric read model (issue #840) — the third one beside Queue
	// (dispatch-centric) and Runs (run-centric). It folds `runs` and `dispatches`
	// onto the unit an operator recognises (a pull request, a board card) and
	// reports the units with no forward path. The whole decision lives in the pure
	// `src/dispatch/item-liveness.ts`; this procedure only supplies the three bounded
	// reads and the per-project policy map, and touches nothing but Postgres — no
	// provider call, no cache, no enrichment, unlike `queued`.
	//
	// "Stalled" is a computed view, never a persisted status: nothing here writes,
	// and a unit stays listed until it moves, is dismissed by an operator
	// ({@link runsRouter.dismissStalled}, issue #880), or ages out of the lookback
	// window.
	//
	// Authorization is `queued`'s shape verbatim, so no new access decision is made
	// here: a chosen `projectId` needs read access, and the unscoped,
	// installation-wide view remains an instance administrator's.
	stalled: authedProcedure
		.input(z.object({ projectId: z.string().min(1).optional() }).optional())
		.query(async ({ ctx, input }): Promise<StalledItem[]> => {
			const since = new Date(Date.now() - ITEM_ACTIVITY_LOOKBACK_MS);
			if (input?.projectId) {
				await assertProjectAccess(ctx.user, input.projectId, 'contributor');
				const record = await findProjectRecordByIdFromDb(input.projectId);
				const projectIds = [input.projectId];
				const [activity, activeDispatches, dismissals] = await Promise.all([
					listTaskActivitySince({ since, projectIds }),
					listActiveDispatchTaskRefs(projectIds),
					listStalledDismissals({ since, projectIds }),
				]);
				return withPullRequestUrls(
					toStalledItems(
						activity,
						activeDispatches,
						{ [input.projectId]: itemLivenessPolicyFor(record) },
						toLivenessDismissals(dismissals),
					),
					new Map(record ? [[record.id, scopeProjectToRepository(record)]] : []),
				);
			}
			assertInstanceAdmin(ctx.user, 'stalled work');
			const [activity, activeDispatches, records, dismissals] = await Promise.all([
				listTaskActivitySince({ since }),
				listActiveDispatchTaskRefs(),
				listAllProjectRecordsFromDb(),
				listStalledDismissals({ since }),
			]);
			const policies = Object.fromEntries(
				records.map((record) => [record.id, itemLivenessPolicyFor(record)]),
			);
			return withPullRequestUrls(
				toStalledItems(activity, activeDispatches, policies, toLivenessDismissals(dismissals)),
				new Map(records.map((record) => [record.id, scopeProjectToRepository(record)])),
			);
		}),

	// Each repository's WIP limit in use (issue #1192): `in flight / limit`, how many
	// new tickets wait for a slot, and every slot holder with what it is doing — and
	// whether it waits on the operator, derived from the item-liveness classifier
	// rather than persisted (`src/queue/wip-usage.ts`). Postgres only, like `stalled`.
	//
	// Authorization is `stalled`'s verbatim: a chosen `projectId` needs read access,
	// and the unscoped, installation-wide view remains an instance administrator's.
	wip: authedProcedure
		.input(z.object({ projectId: z.string().min(1).optional() }).optional())
		.query(async ({ ctx, input }): Promise<WipUsageEntry[]> => {
			if (input?.projectId) {
				await assertProjectAccess(ctx.user, input.projectId, 'contributor');
				const record = await findProjectRecordByIdFromDb(input.projectId);
				return loadWipUsage(record ? [record] : [], [input.projectId]);
			}
			assertInstanceAdmin(ctx.user, 'WIP usage');
			return loadWipUsage(await listAllProjectRecordsFromDb());
		}),

	// One project's whole pipeline state in one call (issue #1340): its unsettled
	// runs and the runs that failed in the window, every open dispatch, and how many
	// runs settled in the window by status — `./pipeline-snapshot.ts`. The read behind
	// the operator MCP server's `pipeline_snapshot` tool, meant to be cheap enough
	// for a periodic guard. Postgres only, every list bounded.
	//
	// Authorization is `runs.list`'s with a `projectId`: contributor access to the
	// one project, a non-member reading it as not found. There is deliberately no
	// installation-wide form. Not part of `runReadProcedures`, so the operator tRPC
	// surface does not gain it.
	pipelineSnapshot: authedProcedure
		.input(PipelineSnapshotInputSchema)
		.query(async ({ ctx, input }): Promise<PipelineSnapshot> => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			return loadPipelineSnapshot(input.projectId, input.windowHours);
		}),

	// One project's run and merge counts for a period (issue #1345) — the read
	// behind the operator MCP server's `pipeline_stats` tool. Two grouped counts in
	// the runs repository, Postgres only: runs started in `[since, until)` by status
	// and by phase, and distinct pull requests merge automation merged in it per
	// repository. `until` defaults to now and is echoed back, so the caller sees the
	// period actually counted.
	//
	// Authorization is `pipelineSnapshot`'s: contributor access to the one project,
	// a non-member reading it as not found, and no installation-wide form. Not part
	// of `runReadProcedures`, so the operator tRPC surface does not gain it.
	stats: authedProcedure
		.input(PipelineStatsInputSchema)
		.query(async ({ ctx, input }): Promise<PipelineStats> => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			const range = {
				since: new Date(input.since),
				until: input.until === undefined ? new Date() : new Date(input.until),
			};
			const [runCounts, mergedPrsByRepository] = await Promise.all([
				countRunsByStatusAndPhase(input.projectId, range),
				countMergedPullRequestsByRepository(input.projectId, range),
			]);
			return {
				runsByStatus: runCounts.byStatus,
				runsByPhase: runCounts.byPhase,
				mergedPrsByRepository,
				since: range.since.toISOString(),
				until: range.until.toISOString(),
			};
		}),

	// Every dispatch of one task or pull request, oldest first, with its state,
	// phase, attempts, outcome, wait reason, last error and the run it executed
	// against (issue #1340) — the read behind the MCP `dispatch_history` tool.
	// Authorization is `pipelineSnapshot`'s.
	dispatchHistory: authedProcedure
		.input(DispatchHistoryInputSchema)
		.query(async ({ ctx, input }): Promise<DispatchHistory> => {
			const { projectId, ...filter } = input;
			await assertProjectAccess(ctx.user, projectId, 'contributor');
			return loadDispatchHistory(projectId, filter);
		}),

	// Fire a run's retry immediately ("Retry now", issues #136, #284).
	//
	// Scope: `deferred` or terminally `failed` runs. The retry is a *dispatch*
	// transition, never a direct run-row flip: the run stays `deferred`/`failed`
	// until the worker actually claims the dispatch and starts the attempt, so a
	// failed enqueue can no longer strand a false `running` run (the exact
	// orphan issue #284 calls out). Two shapes:
	//
	//  1. The run has an active dispatch (`retry-scheduled`, or event-blocked
	//     `pending`) — the common case. Its stored payload gets the operator's
	//     overrides folded in and the dispatch is atomically re-opened for an
	//     immediate attempt (`reopenDispatchForManualRetry`); losing that
	//     conditional update to a concurrent pickup returns CONFLICT.
	//  1b. The run's dispatch is `leased`/`running` but **its lease has lapsed**
	//     (issue #1017, `../../dispatch/claim-liveness.ts`), so nothing is
	//     honouring that claim. That is the same verdict the lease-expiry sweep
	//     would reach minutes later, so the claim is taken back here
	//     (`takeOverStaleDispatchForManualRetry`, a compare-and-set on the claim
	//     columns) and the retry proceeds as in 1. A claim whose lease still
	//     holds is refused — with its own message, not this path's — however
	//     quiet the machine it is bound to has gone: the lease bounds the phase,
	//     the transport does not (PR #1021 review, F1).
	//  2. No active dispatch (a terminally `failed` run, or a legacy row whose
	//     retry intent was lost) — reconstruct from the run's stored
	//     `jobPayload` and create a fresh dispatch. The one-active-dispatch-per-
	//     run unique index turns a double-click into CONFLICT, not two runs. A
	//     `deferred` run in this shape is the stranded one issue #1017 also
	//     surfaces in the dashboard (`retryScheduled` on `getById`): nothing is
	//     scheduled for it, and this is the button that moves it.
	//
	// Cap-bypass: every path resets `rateLimitRetryAttempt` and every automatic-retry
	// counter (`automaticRetryAttempt`, `authRetryAttempt`) to 0, so a manual retry
	// always gets a fresh budget —
	// including a run whose next *automatic* attempt would itself have tripped
	// `MAX_RATE_LIMIT_RETRIES` or its automatic-retry policy's bound (issue #1075).
	// Path 1 is also what makes Retry now supersede a pending automatic retry: it
	// reopens that same `retry-scheduled` dispatch, so no second run is created.
	//
	// Placement (issue #1101): neither path dispatches a continuation of a preserved
	// checkout whose machine the run never recorded — the eligibility gate would
	// refuse it as `preserved-worker-unknown` on every re-check (issue #954). A
	// fresh-start retry that merely inherited that intent restarts the phase instead;
	// a retry that is itself a continuation is refused, pointing at "Reset & restart"
	// (`placeableRetryJob`).
	//
	// Only limit: reconstruction needs a stored `jobPayload`. A run recorded
	// without one (older rows, or a create path that didn't persist it) can't be
	// rebuilt and is rejected with a clear message.
	retryNow: authedProcedure
		.input(
			z.object({
				runId: z.string().min(1),
				cli: AgentCliSchema.optional(),
				model: z.string().min(1).optional(),
				reasoning: ReasoningLevelSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			// Driving a run (retrying it) is a `member`+ action on its project.
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);
			requirePipelineRun(run, input.runId);
			requireRetryableStatus(run, input.runId);

			// Clear any stale user-termination flag before re-running this row: a run
			// terminated while deferred keeps its cancellation entry (issue #166), and
			// re-running reuses the same immutable run id — without this the worker's
			// start-check would instantly terminate the fresh attempt.
			await clearRunCancellation(input.runId, {
				action: 'retry',
				projectId: run.projectId,
				taskId: run.taskId,
				phase: run.phase,
			});

			const isRecovery = run.recovery?.state === 'preserved';
			const applyingOverride =
				input.cli !== undefined || input.model !== undefined || input.reasoning !== undefined;
			let startFresh = run.status === 'failed' || run.agentSessionId === null || applyingOverride;
			let recoveryMode: RecoveryMode | undefined;
			if (isRecovery) {
				recoveryMode = applyingOverride ? 'fresh' : 'resume';
				startFresh = applyingOverride;
			}
			// A `checkpointed` run's preserved checkout is adopted on the strength of its
			// Tier 2 checkpoint, never a session (issue #503) — and a cli/model override is
			// compatible with that, since a continuation always runs a fresh session and is
			// CLI-agnostic by construction. Without this the manual retry would try to
			// provision over a deliberately preserved worktree and settle blocked.
			if (run.status === 'checkpointed') {
				recoveryMode = 'checkpoint';
				startFresh = false;
			}

			const active = await getActiveDispatchByRunId(run.id);
			if (active) {
				// Fold the overrides into the dispatch's stored payload (authoritative
				// at claim time) and re-open it for an immediate attempt.
				const stored = SwarmJobSchema.safeParse(active.jobPayload);
				if (!stored.success) throw staleDispatchPayload(input.runId);
				const continuesSession = failedRunContinuesPreservedSession(
					run,
					stored.data,
					applyingOverride,
				);
				const job = placeableRetryJob(
					reconstructRetryJob(
						stored.data,
						run.id,
						run.phase,
						input.cli,
						input.model,
						input.reasoning,
						startFresh && !continuesSession,
						continuesSession ? 'resume' : recoveryMode,
						run.recovery?.agentSessionId ?? run.agentSessionId,
					),
					run,
					startFresh,
				);
				const markedAt = await markNextAttemptAsRetry(run.id);
				let reopened: Awaited<ReturnType<typeof reopenActiveDispatchForRetry>>;
				try {
					reopened = await reopenActiveDispatchForRetry(active, job);
				} catch (err) {
					await unmarkRefusedRetry(run.id, markedAt);
					throw err;
				}
				if (!reopened) {
					await unmarkRefusedRetry(run.id, markedAt);
					throw alreadyRetrying();
				}
				try {
					await publishDispatchWakeUp(reopened);
				} catch (err) {
					// The durable intent is already recorded; the reconciler re-publishes.
					logger.warn('retryNow: failed to publish wake-up (reconciler will repair)', {
						dispatchId: reopened.id,
						error: describeError(err),
					});
				}
				return { runId: input.runId, status: 'retrying' as const };
			}

			// No active dispatch — reconstruct from the run row's stored payload.
			if (!run.jobPayload) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Cannot retry run "${input.runId}" — it was created without a job payload.`,
				});
			}
			const continuesSession = failedRunContinuesPreservedSession(
				run,
				normalizeStoredJobPayload(run.jobPayload),
				applyingOverride,
			);
			const job = placeableRetryJob(
				reconstructRetryJob(
					run.jobPayload,
					run.id,
					run.phase,
					input.cli,
					input.model,
					input.reasoning,
					startFresh && !continuesSession,
					continuesSession ? 'resume' : recoveryMode,
					run.recovery?.agentSessionId ?? run.agentSessionId,
				),
				run,
				startFresh,
			);
			const markedAt = await markNextAttemptAsRetry(run.id);
			try {
				await createAndPublishDispatch({
					projectId: run.projectId,
					jobPayload: job,
					priority: priorityFor(job) ?? 0,
					source: 'manual',
					waitReason: 'manual-retry',
					runId: run.id,
					taskId: run.taskId,
					phase: run.phase as TriggerPhase,
				});
			} catch (err) {
				await unmarkRefusedRetry(run.id, markedAt);
				const message = describeError(err);
				// The one-active-dispatch-per-run unique index: a concurrent retry won.
				if (message.includes('uq_dispatches_active_run') || message.includes('duplicate key')) {
					throw alreadyRetrying();
				}
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: `Failed to create the retry dispatch: ${message}`,
				});
			}

			return { runId: input.runId, status: 'retrying' as const };
		}),

	// Terminate a running or deferred run ("Terminate", issue #166).
	//
	// The dashboard and worker are separate processes, so this never touches a
	// PID: it records a durable, run-id-keyed cancellation request in Redis
	// (`requestRunCancellation`) and notifies the worker, then handles the two
	// live states:
	//
	//  - `running`: the published notification reaches the worker as a pushed
	//    `task-cancel` (`src/router/dispatch-cancellation.ts`, issue #549) and the
	//    worker answers it. If the phase is still executing there it aborts via its
	//    `AbortSignal` and settles the row `failed` with the user-termination reason;
	//    if it is *not* — it already finished, or this daemon restarted — the worker
	//    answers the frame with the same terminal cancelled result rather than
	//    ignoring it (issue #724), and re-reports the real outcome instead when it
	//    still holds one undelivered. Either way we don't write the row here: the
	//    worker owns an in-flight run's terminal state, and it is the only party that
	//    knows which of those two it is. So we report `terminating` and let the UI
	//    poll for a settle that now arrives within a round trip rather than at the
	//    `timeoutMs + RESULT_WAIT_MARGIN_MS` lease-window boundary.
	//
	//    The one case that still waits it out is a worker whose transport is down:
	//    nothing can be pushed to it, and the phase may genuinely still be executing
	//    there, so writing the row from here would take the terminal state away from
	//    its owner. Issue #719 settles the narrower, knowable case where a different
	//    daemon process succeeds a session; this remains the lease reconciler's
	//    backstop when no successor handshakes. Since issue #827 the router bounds
	//    the *quiet* end of that case on a liveness heuristic — a worker whose last
	//    heartbeat is older than `max(2 × SWARM_WORKER_HEARTBEAT_TTL_MS, 2m)`, well
	//    past its reconnect ladder — settling such a run about a minute later
	//    (`SWARM_OFFLINE_WORKER_CANCEL_TIMEOUT_MS`) rather than at the phase's agent
	//    timeout, and re-pushing the cancel instead if the worker turns up inside
	//    that minute. Still not from here, and still through the shared settle.
	//
	//  - `deferred`: no agent is running; a delayed BullMQ retry job is waiting.
	//    Remove that job so nothing resurrects the run, then atomically flip the
	//    row `deferred → failed`. If that conditional loses to a concurrent
	//    automatic pickup (the row is now `running`), we fall through to the
	//    running case — the flag we already set makes the worker terminate it.
	//
	// Idempotent and race-safe: a run that already settled (`completed`/`failed`)
	// returns its current state rather than erroring, so a second click or a
	// settle-during-terminate can't terminate a different run or double-act.
	// Keyed on the immutable run id, so a later retry of the same task is never
	// caught by this request.
	terminate: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			// Terminating a run is a `member`+ action on its project.
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);

			requirePipelineRun(run, input.runId);

			// Already terminal — nothing to terminate; report its settled state so a
			// second click (or a run that finished as we clicked) is a no-op, not an
			// error. Only `running`/`deferred` runs are actionable.
			if (run.status === 'completed' || run.status === 'failed') {
				return { runId: run.id, status: run.status };
			}

			// Durably record the intent and notify the worker before doing anything
			// else, so a pickup that races the branches below still sees it. This is
			// the one supported termination action, so its origin is always
			// recorded (issue #308) — `source: 'dashboard'`. `actor` stays absent:
			// tRPC has no auth context today (`src/api/trpc.ts`), so no identity is
			// available at this boundary to record.
			const origin: CancellationOrigin = {
				source: 'dashboard',
				requestedAt: new Date().toISOString(),
			};
			await requestRunCancellation(run.id, origin, {
				action: 'terminate',
				projectId: run.projectId,
				taskId: run.taskId,
				phase: run.phase,
			});

			// Both retry-pending statuses settle the same way (issue #503): a `checkpointed`
			// run has a waiting dispatch and no live agent, exactly like a `deferred` one.
			if (isRetryPendingStatus(run.status)) {
				// Cancel the canonical dispatch and fail the row atomically while still deferred (issue #284).
				// Preserves session info and payload for future recovery retry (issue #306).
				const res = await cancelDeferredRunInDb(run.id, RUN_CANCELLED_MESSAGE, origin);
				if (res.success) {
					if (res.dispatch) {
						await removePendingJobById(wakeJobId(res.dispatch)).catch(() => false);
					}
					// The claim landed while still deferred, so no agent is (or can become)
					// active for this run — reconcile its checkout now (issue #361). A
					// deferred run never held the worktree lease itself, so a present lease
					// means a *different* live run owns the checkout: keep it as
					// `live-leased`. A preserved session keeps the checkout for resume
					// (recorded by `cancelDeferredRunInDb`); with no session, a clean,
					// pushed, unleased checkout is removed and anything else is retained.
					await reconcileDeferredTermination(
						run.id,
						run.projectId,
						run.repository,
						run.taskId,
						res.preservedSession,
					);
					return { runId: run.id, status: 'failed' as const };
				}
				// Report its current state — the flag we set drives the worker to
				// terminate it if it's running.
				const latest = await getRunByIdFromDb(run.id);
				if (latest && (latest.status === 'failed' || latest.status === 'completed')) {
					return { runId: run.id, status: latest.status };
				}
				return { runId: run.id, status: 'terminating' as const };
			}

			// `running`: the worker aborts the agent and settles the row.
			return { runId: run.id, status: 'terminating' as const };
		}),

	// Reset and restart a wedged run ("Reset & restart", issue #424).
	//
	// The last-resort action for a run that neither "Retry now" nor "Terminate"
	// can move because its dispatch, Redis cancellation flag, worktree lease, and
	// recovery record disagree — the state that today needs manual DB and git
	// surgery. It cancels the active dispatch, clears the cancellation flag, tears
	// down the checkout and its lease, clears the recovery record, and re-dispatches
	// the same row from its stored payload with a fresh agent session.
	//
	// It takes no options (issue #744): a reset always discards. It cancels a
	// dispatch a worker just claimed, removes the checkout with any uncommitted
	// changes and unpushed commits — including one on another worker, which honours
	// the `'discard'` intent the replacement dispatch carries — releases a **stale**
	// `live-leased` lease, and resets a `running` row without it being terminated
	// first — since issue #745 by stopping that row's agent itself, over the same
	// cancellation `terminate` records, and waiting for the run to leave `running`
	// before it tears anything down. A stop that never confirms is reported
	// (`agentStop: 'timed-out'`) and the restart happens anyway. A run that cannot be
	// re-dispatched at all comes back `outcome: 'terminated'` with the reason, not as
	// a refusal.
	//
	// The sequence itself lives in `src/dispatch/run-reset.ts` so the CLI can call
	// it without tRPC context; this procedure only authorizes and maps refusals.
	reset: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			// Resolved here for authorization only — the service re-reads the row.
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			// Resetting a run is a drive-the-run action: `member`+, like retry/terminate.
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);

			requirePipelineRun(run, input.runId);

			try {
				return await resetRun(input.runId);
			} catch (error) {
				if (error instanceof RunResetError) {
					throw new TRPCError({ code: RESET_REFUSAL_CODES[error.reason], message: error.message });
				}
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: `Failed to reset run "${input.runId}": ${describeError(error)}`,
				});
			}
		}),

	// What `reset` or `retryNow` would do to one run, without doing it (issue #1346)
	// — the dry run of the operator MCP server's `run_reset` and
	// `dispatch_redispatch_now` tools (`src/mcp/tools/run-actions.ts`).
	//
	// Read-only, but authorized exactly as the mutations it describes — `member` on
	// the run's project, with the same existence-hiding `NOT_FOUND` — so a dry run
	// can never tell a caller about a run the real call would refuse to let them act
	// on. Deliberately not in `runReadProcedures`.
	previewAction: authedProcedure
		.input(z.object({ runId: z.string().min(1), action: PreviewableRunActionSchema }))
		.query(async ({ ctx, input }): Promise<RunActionPreview> => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);
			return previewRunAction(input.action, run);
		}),

	// Wake every dispatch of one project waiting on the dependency gate now (issue
	// #1347) — the operator MCP server's `dependency_waits_wake` tool. The same
	// promotion a merge or a board card reaching done triggers
	// (`promoteDependencyWaits`), with cause `operator`: the gate re-reads the
	// blockers, so a dependent that is still blocked simply re-defers, and the wake
	// spends nothing the re-check timer would not have. A dispatch it could not wake
	// is logged and left on its timer, and is absent from `dispatches`.
	//
	// Driving the queue is `member`+ on the project, like `retryNow`.
	wakeDependencyWaits: authedProcedure
		.input(DependencyWaitsInputSchema)
		.mutation(async ({ ctx, input }): Promise<DependencyWakeResult> => {
			await requireWakeableProject(ctx.user, input.projectId);
			const woken = await promoteDependencyWaits(input.projectId, 'operator');
			return {
				projectId: input.projectId,
				woken: woken.length,
				dispatches: woken.map(toDependencyWaitSummary),
			};
		}),

	// The dispatches `wakeDependencyWaits` would wake, without waking them (issue
	// #1347) — the dry run of `dependency_waits_wake`. Read-only, but gated exactly
	// as the mutation, so a dry run never lists what the real call may not touch.
	// Deliberately not in `runReadProcedures`.
	previewDependencyWake: authedProcedure
		.input(DependencyWaitsInputSchema)
		.query(async ({ ctx, input }): Promise<DependencyWaitSummary[]> => {
			await requireWakeableProject(ctx.user, input.projectId);
			const waiting = await listDependencyWaits(input.projectId);
			return waiting.map(toDependencyWaitSummary);
		}),

	// Force a continuation past the review-verdict safety cap ("Force re-review",
	// issues #511 and #1040).
	//
	// The recovery action for the two states the cap deliberately leaves stopped,
	// each with the continuation its own shape needs. A completed Review run whose
	// last permitted `request-changes` verdict set `manual-intervention-required`
	// gets the corrective sequence (issue #511): one extra review slot, then the
	// Respond-to-review run, after which the normal pipeline (response → follow-up
	// Review) carries on unchanged. A completed Review run that **approved** on a
	// pull request whose allowance is spent and whose reviewed head a later push
	// superseded gets one Review of the pull request's *current* head instead (issue
	// #1040) — there is no requested change to answer, so a response would have
	// nothing to do. Which one applies is the service's call, reported back as
	// `continuation`.
	//
	// Authorized exactly like the comparable run-recovery action, "Reset &
	// restart": driving a run is `member`+ on its project, and a non-member gets
	// the same run-not-found shape rather than learning the run exists.
	//
	// The sequence lives in `src/dispatch/force-re-review.ts`, where its guards run
	// before any mutation and both writes are conditional (so repeated clicks and
	// concurrent requests resolve to one corrective cycle); this procedure only
	// authorizes and maps refusals.
	forceReReview: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			// Resolved here for authorization only — the service re-reads the row.
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);

			requirePipelineRun(run, input.runId);

			try {
				return await forceReReview(input.runId);
			} catch (error) {
				if (error instanceof ForceReReviewError) {
					throw new TRPCError({
						code: FORCE_RE_REVIEW_REFUSAL_CODES[error.reason],
						message: error.message,
					});
				}
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: `Failed to force a re-review for run "${input.runId}": ${describeError(error)}`,
				});
			}
		}),

	// What `forceReReview` would do for one run, without doing it (issue #1348) — the
	// dry run of the operator MCP server's `pr_force_re_review` tool
	// (`src/mcp/tools/pr-actions.ts`): the run's review-cap state, whether the pull
	// request's head moved past the reviewed one, and the service's own refusal.
	//
	// Read-only (its one provider read included), but gated exactly as the mutation
	// it describes — `member`, with the same existence-hiding `NOT_FOUND` — like
	// `previewAction`. Deliberately not in `runReadProcedures`.
	previewForceReReview: authedProcedure
		.input(z.object({ runId: z.string().min(1) }))
		.query(async ({ ctx, input }): Promise<ForceReReviewPreview> => {
			const run = await getRunByIdFromDb(input.runId);
			if (!run) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Run with ID "${input.runId}" not found`,
				});
			}
			await assertProjectAccess(
				ctx.user,
				run.projectId,
				'member',
				`Run with ID "${input.runId}" not found`,
			);
			return previewForceReReviewForRun(run);
		}),

	// Schedule the per-PR conflict check a merged sibling's resolve-conflicts fan-out
	// would have (issue #1348) — the operator MCP server's `pr_recheck_mergeability`
	// tool, for a pull request the fan-out skipped. The job is the fan-out's own
	// (`buildConflictCheckJob`), under its coalesce key and through the producer merge
	// automation's hand-off uses (`scheduleCoalescedDispatch`), so a pending check for
	// the same pull request and base is superseded rather than queued beside, and the
	// per-PR path decides — with all of its own gates — whether Resolve-conflicts runs.
	// The fan-out itself is unchanged.
	//
	// `member`, this router's gate for every mutation. A closed pull request is
	// refused; its base comes from the provider's read of the pull request.
	recheckMergeability: authedProcedure
		.input(MergeabilityRecheckInputSchema)
		.mutation(async ({ ctx, input }): Promise<MergeabilityRecheckResult> => {
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			const plan = await planMergeabilityRecheck(input);
			if (plan.wouldRefuse) throw new TRPCError(plan.wouldRefuse);
			await scheduleCoalescedDispatch(plan.job, plan.coalesceKey, 0, null);
			logger.info('runs.recheckMergeability: scheduled a conflict check', {
				projectId: plan.projectId,
				repository: plan.repository,
				prNumber: plan.prNumber,
				baseBranch: plan.baseBranch,
				userId: ctx.user.id,
			});
			return {
				projectId: plan.projectId,
				repository: plan.repository,
				prNumber: plan.prNumber,
				baseBranch: plan.baseBranch,
				coalesceKey: plan.coalesceKey,
				scheduled: true,
			};
		}),

	// The dry run of `recheckMergeability`: the job it would schedule and the pull
	// request's live mergeability, gated exactly as the mutation is.
	previewMergeabilityRecheck: authedProcedure
		.input(MergeabilityRecheckInputSchema)
		.query(async ({ ctx, input }): Promise<MergeabilityRecheckPlan> => {
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			return planMergeabilityRecheck(input);
		}),

	// Close the work item behind a merged pull request and move its card to Done
	// (issue #1351) — the operator MCP server's `work_item_close` tool, the fix for
	// the consistency check's `merged-pr-open-work-item` finding. Refused unless the
	// pull request is merged (the project's own SCM provider read) and its work item
	// is not already done; both are read fresh here, never trusted from the preview.
	// The write is the provider-agnostic `closeWorkItem` + `moveWorkItem('done')`
	// (`src/dispatch/close-merged-work-item.ts`), then the project's dependency waits
	// are woken with cause `operator` so dependents start now.
	//
	// `member`, this router's gate for every mutation that drives the pipeline.
	closeMergedWorkItem: authedProcedure
		.input(CloseMergedWorkItemInputSchema)
		.mutation(async ({ ctx, input }): Promise<CloseMergedWorkItemResult> => {
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			const { plan, pm, preview } = await planWorkItemClose(input);
			if (preview.wouldRefuse) throw new TRPCError(preview.wouldRefuse);
			const { workItem } = plan;
			if (!workItem) {
				// A plan with no work item always carries a refusal; this only narrows.
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: 'No work item backs this pull request.',
				});
			}
			let result: CloseMergedWorkItemResult;
			try {
				result = await applyCloseMergedWorkItem({ ...plan, workItem }, pm);
			} catch (error) {
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: `Could not close work item "${workItem.title}" (${workItem.id}) behind pull request #${input.prNumber} in ${input.repository}: ${describeError(error)}`,
				});
			}
			logger.info('runs.closeMergedWorkItem: closed the work item behind a merged pull request', {
				projectId: result.projectId,
				repository: result.repository,
				prNumber: result.prNumber,
				workItemId: result.workItem.id,
				woken: result.woken,
				userId: ctx.user.id,
			});
			return result;
		}),

	// The dry run of `closeMergedWorkItem`: the pull request's state, the work item
	// behind it and its current status, and the refusal the real call would answer
	// with. Read-only, but gated exactly as the mutation, so a dry run never reports
	// on what the real call may not touch. Deliberately not in `runReadProcedures`.
	previewCloseMergedWorkItem: authedProcedure
		.input(CloseMergedWorkItemInputSchema)
		.query(async ({ ctx, input }): Promise<CloseMergedWorkItemPreview> => {
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			return (await planWorkItemClose(input)).preview;
		}),

	// Put back action for queued work items (issues #251, #284).
	// Dismiss one stalled liveness unit from the Stalled view (issue #880) — the
	// operator's way of forcing the age-out of a unit that is finished but whose
	// finish SWARM never recorded (a human merged the pull request, a human closed
	// the card), instead of waiting out the 30-day lookback window.
	//
	// The write is a record of the *dismissal*, never a status on the unit: it lands
	// in `stalled_dismissals`, keyed on the unit the operator sees, and `runs.stalled`
	// re-derives the suppression by comparison on every read. No `runs` row is
	// modified or deleted — this touches neither that table nor `dispatches`.
	//
	// **Authorization** is project-scoped at `member`, this router's uniform gate for
	// every mutation (`retryNow`, `terminate`, `reset`, `forceReReview`, `putBack`)
	// and the "drive a project's runs" row of the `src/api/authz.ts` matrix. It is
	// never weaker than the read it mirrors — viewing a project's stalled work is
	// `contributor` on that project, and the unscoped view an instance
	// administrator's — and deliberately stricter than a literal reading of the
	// acceptance criterion, because `contributor` is documented read-only and a
	// dismissal writes a durable row.
	//
	// **`lastActivityAt` is the client's, but only up to server time.** A *stale*
	// client is safe by construction: if a run landed between render and click, the
	// stored instant is the *older* one, the unit's current activity is already past
	// it, and the row is reported again on the next poll — it under-suppresses and
	// can never over-suppress. Recomputing it server-side would cost a second
	// `listTaskActivitySince` to reach the same or a worse answer. What that argument
	// does not cover is a value the dashboard would never send: a *future* instant no
	// activity can ever advance past suppresses the unit's later stalled work for as
	// long as it names, defeating the reappearance the comparison exists for. So the
	// one bound that has to be enforced here is `<= now`, which is where the "later
	// activity always wins" property comes from; anything at or before it is the
	// client's to choose, and the worst it can do is show the row again.
	dismissStalled: authedProcedure
		.input(
			z.object({
				projectId: z.string().min(1),
				/** The row's own `owner/repo` — the unit key's second component. */
				repository: z.string().min(1),
				unit: ItemLivenessUnitKindSchema,
				/** The PR number for a `pull-request` unit, the task id for a `work-item` one. */
				reference: z.string().min(1),
				/** The `lastActivityAt` of the row the operator dismissed, verbatim. */
				lastActivityAt: z.string().datetime(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			// Resolved for its existence alone: the row carries an FK to `projects`, so
			// an instance administrator naming a bogus id gets a clear refusal here
			// rather than a raw constraint violation from Postgres.
			const project = await getProjectByIdFromDb(input.projectId);
			if (!project) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Project with ID "${input.projectId}" not found`,
				});
			}

			// The bound the comparison in `classifyItemLiveness` rests on: a stored
			// instant at or before now can always be overtaken by later activity, so
			// the unit reappears the moment it moves again. Refused rather than
			// clamped, because a future instant is not a stale row the operator saw —
			// it is a request the dashboard cannot produce, and silently rewriting it
			// would report a dismissal of something other than what was asked.
			const lastActivityAt = new Date(input.lastActivityAt);
			if (lastActivityAt.getTime() > Date.now()) {
				throw new TRPCError({
					code: 'BAD_REQUEST',
					message: `Cannot dismiss at a future activity instant "${input.lastActivityAt}"`,
				});
			}

			const { dismissedAt } = await recordStalledDismissal({
				projectId: input.projectId,
				repository: input.repository,
				unit: input.unit,
				reference: input.reference,
				lastActivityAt,
				dismissedBy: ctx.user.id,
			});
			return { dismissedAt: dismissedAt.toISOString() };
		}),

	// Cancels a waiting dispatch (the canonical record — nothing can resurrect
	// it afterwards) and moves its linked card back to backlog.
	putBack: authedProcedure
		.input(
			z.object({
				/** The dispatch id shown by `runs.queued` as `jobId`. */
				jobId: z.string().min(1),
				projectId: z.string().min(1),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			// Putting a queued item back is a `member`+ action on its project; a
			// non-member gets NOT_FOUND before the project is even resolved.
			await assertProjectAccess(ctx.user, input.projectId, 'member');
			const project = await getProjectByIdFromDb(input.projectId);
			if (!project) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Project with ID "${input.projectId}" not found`,
				});
			}

			const dispatch = await getDispatchById(input.jobId);
			if (!dispatch) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Queued dispatch with ID "${input.jobId}" not found`,
				});
			}
			if (dispatch.state !== 'pending' && dispatch.state !== 'retry-scheduled') {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Dispatch "${input.jobId}" is ${dispatch.state} and cannot be put back.`,
				});
			}
			const parsedJob = SwarmJobSchema.safeParse(dispatch.jobPayload);
			if (!parsedJob.success) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Dispatch "${input.jobId}" has an invalid stored payload.`,
				});
			}
			const jobData: SwarmJob = parsedJob.data;

			const phaseHint = deriveQueuedPhaseHint(jobData);
			if (phaseHint !== 'board' && phaseHint !== 'review') {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Job phase hint "${phaseHint}" is not supported for Put back.`,
				});
			}

			let workItemNodeId: string | undefined;
			// The task id the card names in this run's repository (`taskIdForRepository`,
			// the rule `pm-status` keys on) — the WIP-slot key of a board dispatch that
			// never resolved a task id (issue #1185).
			let cardTaskRef: string | undefined;
			const pmManifest = getPMProvider(project.pm.type);
			if (!pmManifest) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `PM Provider for type "${project.pm.type}" not found`,
				});
			}
			const pm = pmManifest.createProvider(project);

			if (jobData.type === 'pm') {
				workItemNodeId = jobData.event.itemId;
				const workItem = await pm.getWorkItem(workItemNodeId);
				if (!workItem.statusId) {
					throw new TRPCError({
						code: 'PRECONDITION_FAILED',
						message: `Work item has no status ID.`,
					});
				}
				// The provider resolved its native status into the canonical pipeline key
				// on the way out of the board read (ai/RULES.md §2); an unmapped status
				// carries none and simply starts no phase.
				const targetPhase = workItem.statusKey
					? resolvePipelinePhaseForStatusKey(workItem.statusKey)
					: undefined;
				if (!targetPhase) {
					throw new TRPCError({
						code: 'PRECONDITION_FAILED',
						message: `Work item status does not start a Planning or Implementation phase.`,
					});
				}
				const repository = repositoryForJob(jobData) ?? project.repo;
				cardTaskRef = taskIdForRepository(workItem, repository);
			} else if (jobData.type === 'scm') {
				const prNumber = jobData.event.workItemId;
				const repoFullName = jobData.event.repoFullName;
				if (prNumber && repoFullName) {
					// The contract's one-card lookup rather than a whole-board read (issue
					// #735). Called directly rather than through `findWorkItemForPullRequest`,
					// whose fail-open swallow is right for the automation gate and wrong here:
					// a provider error must surface, not read as "no linked board card".
					const match =
						(await pm.findWorkItemForArtifact({
							repository: repoFullName,
							kind: 'issue',
							number: prNumber,
						})) ??
						(await pm.findWorkItemForArtifact({
							repository: repoFullName,
							kind: 'pullRequest',
							number: prNumber,
						}));
					workItemNodeId = match?.id;
				}
			}

			if (!workItemNodeId) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Job has no linked board card.`,
				});
			}

			// Cancel the canonical dispatch *before* moving the card: once cancelled,
			// no wake-up or reconciliation can start the phase, so the card move can
			// never race a pickup. Losing the conditional cancel means a worker
			// claimed it in the meantime — surface that instead of moving the card
			// out from under a starting run.
			const cancelled = await cancelDispatchAndWake(
				dispatch.id,
				'Put back to Backlog from the dashboard',
			);
			if (!cancelled) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: `Dispatch "${input.jobId}" was picked up while putting it back — refresh to see its run.`,
				});
			}

			// Putting a board item back must silence its duplicate dispatches too
			// (issue #366), before the single card move below.
			if (jobData.type === 'pm') {
				await cancelDuplicateBoardDispatches(project.id, workItemNodeId, dispatch.id);
			}

			try {
				await pm.moveWorkItem(workItemNodeId, 'backlog');
			} catch (error) {
				throw new TRPCError({
					code: 'INTERNAL_SERVER_ERROR',
					message: `Dispatch cancelled, but moving the board card to backlog failed: ${error instanceof Error ? error.message : String(error)}`,
				});
			}

			// The ticket left the pipeline, so it no longer counts against its
			// repository's WIP limit (issue #1185). Explicit, because the card move above
			// is SWARM's own and its board event never reaches `pm-status`.
			await releasePutBackTicketSlot(project.id, jobData, {
				dispatchTaskId: dispatch.taskId,
				cardTaskRef,
			});

			return { success: true };
		}),
});
