/**
 * The dispatch job processor — dequeued job → trigger lookup → pipeline phase
 * (ai/ARCHITECTURE.md "Components").
 *
 * It runs on the **control plane** (`src/router/dispatcher.ts` is its only
 * caller): `processJob` claims the durable dispatch, resolves the trigger, runs
 * the automation + ADR-001 eligibility gates, binds the selected worker, keeps
 * the run row and dispatch record in step, and translates the phase's result (or
 * failure) into a `JobOutcome`. Running the phase itself is the one pluggable
 * step ({@link ProcessJobDeps.executePhase}) — it happens on the selected worker,
 * which is handed an assignment over the transport and reports back.
 *
 * The other half this module owns is {@link runAssignedPhase}: the single
 * per-phase switch that maps already-resolved {@link AssignedPhaseInputs} onto a
 * `runXPhase` orchestrator (`src/pipeline/*`), which owns the whole run —
 * worktree provisioning + environment graft (SWARM-14/15), the agent CLI
 * (SWARM-16), reading its hand-off file, posting back to the PM board, and
 * cleanup. That switch runs *on the worker*
 * (`src/transport/assignment-execution.ts`); it lives here so both halves of one
 * dispatch stay described in one place.
 *
 * Queue-agnostic on purpose: `processJob` takes an already-validated `SwarmJob`
 * and knows nothing about BullMQ, so tests drive it directly and the consumer
 * that dequeues for it stays a thin shell.
 */

import { resolveWipLimit } from '../config/project-repository.js';
import type { AgentDefaults, ProjectConfig } from '../config/schema.js';
import { getAppSettings } from '../db/repositories/appSettingsRepository.js';
import {
	ACTIVE_DISPATCH_STATES,
	BRANCH_WRITING_PHASES,
	bindDispatchToRun,
	cancelClaimedDispatch,
	claimWorkerForDispatch,
	completeDispatch,
	type DispatchResolution,
	type DispatchRow,
	type DispatchWaitReason,
	deferDispatchToPending,
	failDispatch,
	findActivePlanningDispatchForTask,
	findExecutingDispatchForTask,
	findExecutingWritingDispatchForPullRequest,
	getDispatchById,
	markDispatchRunning,
	recordDispatchResolution,
	scheduleDispatchRetry,
} from '../db/repositories/dispatchesRepository.js';
import { findProjectByIdFromDb } from '../db/repositories/projectsRepository.js';
import {
	abandonReviewVerdict,
	abandonReviewVerdictOwnedBy,
	getSubmittedReviewSlot,
	isCapReachingRequestChanges,
} from '../db/repositories/reviewVerdictsRepository.js';
import {
	openRunAttempt,
	reopenAdoptedRunAttempt,
} from '../db/repositories/runAttemptsRepository.js';
import {
	type CompleteRunInput,
	completeRun,
	createRun,
	failRunFromStatus,
	findStoredCommitSubject,
	findStoredPullRequestUrl,
	findStoredTaskBranch,
	getLatestCompletedPlanningScope,
	getLatestRunForTask,
	getRunByIdFromDb,
	hasCompletedRunForTask,
	isPipelineRun,
	isRetryPendingStatus,
	listRunPassedOverWorkerIds,
	type RunStatus,
	recordRunBranchHolder,
	recordRunCommitUnavailableWorker,
	recordRunPreservedWorker,
	recordRunTransportLostWorker,
	resetRunToRunning,
	storeRunLogs,
	updateRunJobPayload,
} from '../db/repositories/runsRepository.js';
import { countWipSlots, type WipSlotHolder } from '../db/repositories/wipSlotsRepository.js';
import { supersedeApprovalsParkedAtHead } from '../dispatch/base-push-supersession.js';
import { scheduleCiNoFixRecovery } from '../dispatch/ci-no-fix-recovery.js';
import {
	claimDispatchForJob,
	createAndPublishDispatch,
	DISPATCH_LEASE_OWNER,
	parseDispatchPayload,
	promoteAvailabilityWaitsForWorker,
	promotePullRequestInFlightWaits,
	promoteTaskInFlightWaits,
	publishDispatchWakeUp,
} from '../dispatch/dispatcher.js';
import { findTaskIdForPrBranch } from '../dispatch/pr-branch-task.js';
import {
	jobContinuesPreservedCheckout,
	lostTransportPreservedWaitEndsAt,
	type PreservedContinuationKind,
	preservedCheckoutMachineUnknown,
	preservedContinuationKind,
} from '../dispatch/preserved-worker.js';
import {
	type ResolveProblemSettle,
	type ResolveProblemSkip,
	resolveProblemTrigger,
	revokeResolveProblemAccess,
	verifyResolveProblemOutcome,
} from '../dispatch/resolve-problem.js';
import { derivePreRunPendingPayload, deriveRetryJobPayload } from '../dispatch/retry-payload.js';
import {
	admitTicket,
	type BoardTriggerResult,
	isWipExemptTicket,
	rankAdmittedTicketDispatch,
	recordTicketPullRequest,
	releaseTicketSlot,
	wipLimitWaitReason,
} from '../dispatch/wip-limit.js';
import type {
	AgentCli,
	AgentCliResult,
	ReportedAgentResult,
	runAgentCli,
} from '../harness/agent-cli.js';
import {
	type AgentFailure,
	type AgentFailureKind,
	AgentRunError,
	agentRunError,
} from '../harness/agent-failure.js';
import { capabilityFor, DEFAULT_MODEL_PER_CLI, type ReasoningLevel } from '../harness/models.js';
import { getWorker } from '../identity/worker-service.js';
// Side-effect import: registers every provider manifest into its registry before
// `buildTriggerContext` resolves a dequeued job's `providerId` below. Declared here
// as well as in the entry points, so no caller can reach this module with an empty
// registry.
import '../integrations/entrypoint.js';
import { requireProjectPMAdapter, requireProjectPMProvider } from '../integrations/pm/registry.js';
import { requireProjectSCMProvider, requireSCMProvider } from '../integrations/scm/registry.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { describeProviderUnavailable, isProviderServerError } from '../lib/provider-errors.js';
import {
	type Checkpoint,
	checkpointAdvanced,
	judgeCheckpointContinuation,
	resolveMaxContinuations,
	resolveMaxContinuationsWithoutProgress,
	tryReadCheckpoint,
} from '../pipeline/checkpoint.js';
import {
	DependencyBlockedError,
	type HeldDependencyBlocker,
} from '../pipeline/dependency-guard.js';
import type { ScheduleFollowUpReview } from '../pipeline/follow-up-review.js';
import { runImplementationPhase } from '../pipeline/implementation.js';
import { phaseLabel } from '../pipeline/phase-label.js';
import { type ProposedScope, runPlanningPhase } from '../pipeline/planning.js';
import { evaluatePreplan, hasPlannedLabel, isPreplanSkip } from '../pipeline/preplan.js';
import {
	runResolveConflictsCatchUp,
	runResolveConflictsPhase,
} from '../pipeline/resolve-conflicts.js';
import {
	type ResolveProblemReport,
	runResolveProblem,
	type SwarmMcpAccess,
} from '../pipeline/resolve-problem.js';
import { type RespondCiOutcome, runRespondToCiPhase } from '../pipeline/respond-to-ci.js';
import { runRespondToReviewPhase } from '../pipeline/respond-to-review.js';
import {
	BlockedRecoveryError,
	canResumeSessionOnRetry,
	checkpointFallbackApplies,
} from '../pipeline/resume.js';
import {
	REVIEW_VERDICTS,
	type ReviewAutomationOutcome,
	type ReviewVerdict,
	runReviewPhase,
} from '../pipeline/review.js';
import type { ReviewVerdictLedger } from '../pipeline/review-ledger.js';
import { isArtifactNumberTaskId } from '../pipeline/task-branch.js';
import {
	hasAutomationLabel,
	missingAutomationLabelMessage,
	resolveAutomationLabel,
} from '../pm/automation-label.js';
import { type PmStatusKey, resolvePipelinePhaseForStatusKey } from '../pm/pipeline.js';
import { findWorkItemForPullRequest } from '../pm/pull-request-work-item.js';
import type { PMProvider, WorkItem } from '../pm/types.js';
import {
	type CancellationOrigin,
	clearRunCancellation,
	getRunCancellationOrigin,
	isRunCancellationRequested,
	RUN_CANCELLED_MESSAGE,
} from '../queue/cancellation.js';
import {
	type PhaseRecovery,
	type PmWebhookJob,
	type ResolveProblemJob,
	repositoryForJob,
	type ScmWebhookJob,
	type SwarmJob,
	SwarmJobSchema,
} from '../queue/jobs.js';
import { priorityFor } from '../queue/producer.js';
// Type-only: the push itself is injected through {@link ProcessJobDeps}, since the
// control plane is the side holding worker sockets.
import type { WorkerUpdatePushResult } from '../router/worker-update-dispatch.js';
import type { CiDiagnosis } from '../scm/ci-diagnosis.js';
import {
	DeliveryDeferredError,
	isUnretryableDeliveryFailure,
	type ReviewAbsorbed,
	type ScmDeliveryProvider,
} from '../scm/delivery.js';
import type { WorkerBranchUpdateOutcome } from '../scm/merge.js';
import { SWARM_GENERATED_FOOTER } from '../scm/swarm-origin.js';
import type { TriggerRegistry } from '../triggers/registry.js';
import {
	buildConflictResolutionKey,
	refreshConflictResolutionClaim,
	releaseConflictResolution,
} from '../triggers/resolve-conflicts-dedup.js';
import {
	buildRespondToCiAttemptKey,
	releaseRespondToCiAttempt,
} from '../triggers/respond-to-ci-attempts.js';
import {
	buildReviewDispatchKey,
	refreshReviewDispatchClaim,
	releaseReviewDispatch,
	releaseReviewDispatchHeldBy,
	reviewDispatchClaimOwner,
} from '../triggers/review-dispatch-dedup.js';
import {
	isPrioritizedContinuationPhase,
	type TriggerContext,
	type TriggerDecline,
	type TriggerPhase,
	type TriggerResult,
} from '../triggers/types.js';
import { CommitUnavailableError } from '../worktree/commit-availability.js';
import { reconcileTerminatedWorktree } from '../worktree/termination-cleanup.js';
import { DEFAULT_AGENT_TIMEOUT_MS, resolveAgentTimeoutMs } from './agent-timeout.js';
import {
	type AssigneeRequirementVerdict,
	checkAssigneeRequirement,
	resolveRequireAssignee,
} from './assignee-requirement.js';
import {
	type AutomaticRetryAttemptCounter,
	automaticRetryPolicyFor,
	PRESERVED_WORK_RETRY_POLICY,
	preservedWorkRetryPolicyFor,
} from './automatic-retry-policy.js';
import {
	maxDependencyRechecks,
	resolveDependencyMaxWaitMs,
	resolveDependencyRecheckIntervalMs,
} from './dependency-recheck.js';
import {
	type DispatchGateOptions,
	type DispatchIneligibilityReason,
	type DispatchSelection,
	evaluateDispatchEligibility,
	type GateDecision,
	isAvailabilityRefusal,
	preservedWorkerLostTransportExpiredMessage,
	WorkerIneligibleError,
} from './eligibility-gate.js';
import type { WorkerExecutionIdentity } from './execution-identity.js';
import {
	diagnoseFailure,
	type FailureDiagnosis,
	isImplementationNothingToDeliverFailure,
	isMergeVerificationRefusal,
	type KnownFailureCondition,
} from './failure-diagnosis.js';
import { notifyBlockingFailure } from './failure-notification.js';
import { GitWorktreeManager } from './git-worktree-manager.js';
import { resolveMaxJobAgeMs } from './job-freshness.js';
import {
	adoptWorkerBranchUpdate,
	type MergeAutomationSettledOutcome,
	processMergeAutomationDispatch,
	requestMergeAutomation,
} from './merge-automation.js';
import { loadRunnableDispatchDemands } from './pool-demand.js';
import {
	beginRunCancellationTracking,
	linkRunAbortController,
	RunTerminatedError,
	unregisterRunController,
} from './run-cancellation.js';
import { PHASE_DEFAULT_CLI, phaseAgentConfig, resolveTargetPolicy } from './target-policy.js';
import { selectTarget, type TargetSelection } from './target-selection.js';
import { resolveShuffleWorkers } from './worker-rotation.js';
import {
	processWorkerUpdateDispatch,
	type WorkerUpdateSettledOutcome,
} from './worker-update-dispatch.js';

/** What became of a dequeued job — returned to BullMQ as the job's result. */
export type JobOutcome =
	| {
			status: 'no-trigger';
			/**
			 * Set when this delivery matched nothing because another dispatch holds
			 * the PR+SHA review-dispatch slot, and the run it carried was therefore
			 * **deferred** rather than failed for it (issue #1019): the dispatch is
			 * `retry-scheduled` on the holder's remaining lease, not settled. Absent
			 * on every ordinary no-trigger, where the delivery really did match
			 * nothing and its dispatch is completed here.
			 */
			heldClaimRetryScheduled?: true;
	  }
	| {
			/**
			 * The wake-up's dispatch record refused the claim (cancelled, completed,
			 * superseded, held elsewhere, or a duplicate attempt for a run that
			 * already has one) — the delivery is dropped without touching anything
			 * (issue #284): terminal dispatch states cannot be resurrected. Also a
			 * second concurrent delivery of an attempt this process is already
			 * executing (`reason: 'redelivered'`, issue #1208), which the claim's
			 * same-owner re-claim lets through.
			 */
			status: 'dispatch-refused';
			reason: string;
	  }
	| { status: 'skipped-in-flight'; phase: TriggerPhase; taskId: string }
	| {
			/**
			 * The dispatch resolved a phase, but the work item is not eligible for
			 * automation — today only "it lacks the project's automation label"
			 * (issue #131); #339's worker-authorization gate settles the same way
			 * with a different `reason`. No slot, no worktree, no tokens spent.
			 */
			status: 'skipped-not-eligible';
			phase: TriggerPhase;
			taskId: string;
			reason: string;
	  }
	// A merge-automation dispatch settled (merged, refused, retry-scheduled, or
	// failed) — the agent-less dispatch kind (issue #292).
	| MergeAutomationSettledOutcome
	// A worker-update dispatch settled (pushed, superseded, or waiting for the
	// machine to reconnect) — the machine-scoped agent-less kind (issue #972).
	| WorkerUpdateSettledOutcome
	| {
			status: 'phase-succeeded';
			phase: TriggerPhase;
			taskId: string;
			exitCode: number | null;
			signal: NodeJS.Signals | null;
			timedOut: boolean;
			durationMs: number;
	  }
	| {
			status: 'phase-failed';
			phase: TriggerPhase;
			taskId: string;
			error: string;
			/** Evidence-based guidance shown alongside the raw technical error. */
			failureDiagnosis?: FailureDiagnosis;
			/**
			 * True when this failure is a cancellation (the durable marker was found
			 * set), not an agent/provider failure — drives the dispatch-settle branch's
			 * cancel-vs-fail choice structurally instead of string-comparing `error`.
			 */
			cancelled?: boolean;
			/**
			 * The continuation a `transport-lost` failure was re-attempting when its retry
			 * budget ran out (issue #1141) — see {@link carriedContinuationFor}. The settle
			 * keeps the row's pin and session for it, so "Retry now" still continues the
			 * preserved work on the machine that holds it rather than starting over.
			 */
			carriedContinuation?: PreservedContinuationKind;
			/**
			 * True when this failure left this phase's checkpoint in a preserved checkout
			 * that Tier 2 judged continuable, but whose continuation or retry budget is
			 * spent. The settle records the machine holding it (issue #1219), so "Retry
			 * now" continues from that checkpoint there instead of starting over.
			 */
			preservesCheckpoint?: boolean;
	  }
	| {
			status: 'phase-deferred';
			phase: TriggerPhase;
			taskId: string;
			/** How long the worker should wait before re-enqueuing this job. */
			retryDelayMs: number;
			/** The originating failure message, for the re-enqueue log line. */
			reason: string;
			/** The retry attempt count *before* this deferral (0 on the first). */
			attempt: number;
			/**
			 * True for a rate-limit or genuinely-interrupted-timeout deferral (any
			 * phase, any CLI): the retry should resume the preserved session rather
			 * than start fresh. Drives `resumeSession` on the re-enqueued job and
			 * whether the captured `agentSessionId` is kept on the deferred row.
			 */
			resumable: boolean;
			/**
			 * The session id the stopped run's CLI itself reported, which a
			 * {@link resumable} retry resumes in preference to the job's assigned id
			 * (issue #1266) — a self-minting CLI never learns SWARM's.
			 */
			resumeSessionId?: string;
			/**
			 * Set when this deferral is a **Tier 2 checkpoint continuation** (issue #503,
			 * `docs/CHECKPOINTS.md`): native session resume could not serve the stop, but
			 * the preserved checkout carries this parsed `swarm_checkpoint.json`. Its
			 * presence is the marker — there is deliberately no second boolean beside it
			 * that could disagree — and it makes the settle record `checkpointed` with the
			 * checkpoint on the row instead of `deferred` with a session id, and the retry
			 * carry `recoveryMode: 'checkpoint'`. Always accompanied by
			 * `resumable: false`: a continuation resumes no session.
			 */
			checkpoint?: Checkpoint;
			/** The run's checkpoint-continuation count after this settle — set with {@link checkpoint}. */
			continuationCount?: number;
			/** The run's progress-bearing continuation count after this settle (issue #1256) — set with {@link checkpoint}. */
			continuationProgressCount?: number;
			/** The run's consecutive no-progress streak after this settle (issue #1256) — set with {@link checkpoint}. */
			continuationNoProgressStreak?: number;
			/**
			 * True when this continuation is charged to the run's own continuation budget
			 * (issue #1256) — a timeout or stall, not a usage limit — so the retry spends
			 * no rate-limit attempt: the two continuation limits are its bound.
			 */
			continuationBudgetCharged?: boolean;
			/** True when the retry must reuse deterministic-delivery progress, not an agent session. */
			resumeDelivery?: boolean;
			/**
			 * The continuation a `transport-lost` deferral re-attempts (issue #1138) — see
			 * {@link carriedContinuationFor}. Unlike {@link resumable}, {@link checkpoint} and
			 * {@link resumeDelivery}, it is not derived from this attempt's result (a lost
			 * transport reports none): the retry carries the attempt's own recovery intent,
			 * and the settle keeps the row describing that continuation and re-records its pin.
			 */
			carriedContinuation?: PreservedContinuationKind;
			/**
			 * True when a PM-driven phase was actually entered before it deferred.
			 * This preserves board dispatch intent without implying that
			 * Implementation successfully provisioned its task branch.
			 */
			pmPhaseStarted?: boolean;
			/**
			 * The `runs` row this deferral belongs to (issue #136), when one was
			 * created/reused for this job. Carried onto the re-enqueued job so the
			 * retry resets the same row instead of inserting a new one. Absent when
			 * the deferral happened before a run row could be persisted.
			 */
			runId?: string;
			/**
			 * Set when this is a prioritized continuation deferral (issue #214): its
			 * dispatch dedup claim is being held open, so `reenqueueDeferred` threads
			 * `continuationDispatchClaimed` onto the retry job — the handler reuses the
			 * held claim rather than re-claiming (which would drop the run as a duplicate).
			 */
			continuationDispatchClaimed?: boolean;
			/**
			 * A pre-run deferral (`task-in-flight`, `pr-in-flight`, `wip-limit`). Unlike
			 * a provider failure, its dispatch is returned to `pending` and awakened
			 * only by an event — what it waits on freeing — not a timer.
			 */
			pendingDispatch?: boolean;
			/**
			 * The classified failure kind behind a scheduled-retry deferral — maps
			 * onto the dispatch record's wait reason so the Queue UI can explain
			 * *why* the retry is waiting (issue #284).
			 */
			failureKind?: DeferrableFailure['kind'];
			/**
			 * A dependency re-check deferral (issue #330), not an agent failure: the
			 * dispatch waits (`dependency`) on an unfinished prerequisite and consumes the
			 * separate {@link SwarmJob.dependencyRecheckAttempt} budget, leaving the
			 * rate-limit budget untouched.
			 */
			dependencyRecheck?: boolean;
			/**
			 * The prerequisites a {@link dependencyRecheck} deferral waits on, recorded on
			 * the retry payload so the Queue can name and link them (issue #1087).
			 */
			dependencyBlockers?: NonNullable<SwarmJob['dependencyBlockers']>;
			/**
			 * A worker-eligibility re-check deferral (issue #339): the federated
			 * dispatch gate found no eligible worker for this phase, so the dispatch
			 * waits (`worker-eligibility`) on its own budget — again token-free, since
			 * the gate runs before any worktree or agent.
			 */
			workerEligibilityRecheck?: boolean;
			/**
			 * This eligibility wait is the **preserved-checkout pin** (issue #567): the
			 * dispatch continues machine-local state and the machine holding it is busy
			 * or offline. Reads as its own dispatch wait reason (`preserved-worker`) and
			 * is the one deferral with no budget — bar a machine that lost its transport
			 * under this run (issue #1141) — see {@link deferWorkerIneligible}.
			 */
			preservedWorkerWait?: boolean;
			/**
			 * The gate's own refusal reason behind a `workerEligibilityRecheck`
			 * deferral (issue #607). Carried so the settle can record *which kind of
			 * wait* the dispatch is in — a machine that is merely busy or offline, or a
			 * refusal only a human can clear — see {@link deferralWaitReason}.
			 */
			workerIneligibilityReason?: DispatchIneligibilityReason;
			/**
			 * An automatic retry of a failure that used to be terminal (issue #1075,
			 * `./automatic-retry-policy.ts`), naming the job counter its registry entry
			 * counts on: the retry consumes that kind's own budget, leaving the
			 * rate-limit one and every other kind's untouched, and `attempt` is read from
			 * that counter.
			 */
			automaticRetry?: AutomaticRetryAttemptCounter;
			/**
			 * The one automatic retry of a run that failed terminally while holding
			 * preserved work (issue #1257, {@link deferPreservedWorkRetry}), naming that
			 * work. The retry consumes the separate
			 * {@link SwarmJob.preservedWorkRetryAttempt} budget and waits on its own
			 * `preserved-work-retry` reason.
			 */
			preservedWorkRetry?: PreservedContinuationKind;
	  };

/**
 * A persistent usage/session limit — or a run that keeps getting aborted —
 * shouldn't retry forever. Cap the loop so a genuinely exhausted quota (or a
 * misclassified failure, or a job that reliably crashes the worker) eventually
 * surfaces as a real `phase-failed` instead of re-enqueuing indefinitely.
 */
const MAX_RATE_LIMIT_RETRIES = 6;
/**
 * Capacity is transient, but retrying the same saturated model repeatedly is
 * unlikely to help. Allow two short retries, then suggest another configured
 * model instead of applying the longer quota-reset policy.
 */
const MAX_CAPACITY_RETRIES = 2;
/**
 * Dependency re-check cadence + budget (issue #330). A blocked Implementation
 * re-checks its prerequisites every {@link DEPENDENCY_RECHECK_INTERVAL_MS} — a
 * token-free deferral (the gate runs before any worktree/agent) — for up to
 * {@link MAX_DEPENDENCY_RECHECKS} attempts, then settles failed with an actionable
 * "must be done first" message rather than waiting forever. Both derived from env
 * (`SWARM_DEPENDENCY_RECHECK_MS` / `SWARM_DEPENDENCY_MAX_WAIT_MS`). Since issue
 * #1173 the interval is the fallback: a blocker in the project becoming done wakes
 * the dependency waits at once (`promoteDependencyWaits`), spending no extra attempt.
 */
const DEPENDENCY_RECHECK_INTERVAL_MS = resolveDependencyRecheckIntervalMs();
const MAX_DEPENDENCY_RECHECKS = maxDependencyRechecks(
	DEPENDENCY_RECHECK_INTERVAL_MS,
	resolveDependencyMaxWaitMs(),
);
/**
 * The federated eligibility gate's re-check (issue #339) waits on exactly the
 * same kind of external condition as the dependency gate — a human granting
 * consent, an admin approving an enrollment, an assignee's worker finishing its
 * current run — and is equally token-free (it runs before any worktree or
 * agent), so it deliberately shares that cadence and budget rather than
 * introducing a second pair of knobs. Its *attempt counter* is separate
 * (`workerEligibilityRecheckAttempt`), so waiting on a dependency and waiting on
 * a worker never consume each other's budget.
 */
const ELIGIBILITY_RECHECK_INTERVAL_MS = DEPENDENCY_RECHECK_INTERVAL_MS;
const MAX_ELIGIBILITY_RECHECKS = MAX_DEPENDENCY_RECHECKS;
/**
 * Floor on the retry delay, deliberately above the review-dispatch-dedup TTL
 * (5 min, `src/triggers/review-dispatch-dedup.ts`): a review retry that fires
 * only after the claim has expired re-acquires it cleanly, so we never have to
 * release/refresh a claim that a *generic* failed run might have posted under.
 * A rate-limited or aborted run never posted anything anyway, but the retry
 * still has to land after the claim it (may have) left behind expires — this
 * is also the flat delay used for an `aborted` retry (see
 * {@link retryDelayForFailure}), which has no reset time to compute from.
 */
const MIN_RETRY_DELAY_MS = 6 * 60 * 1000;
/**
 * Slack between the longest wait this policy will schedule and the age at which a
 * wake-up is discarded — the lag between a delayed job firing and the consumer
 * actually dequeuing it.
 */
const WAKE_UP_FRESHNESS_MARGIN_MS = 15 * 60 * 1000;
/**
 * Ceiling on the wait a *reported* reset can buy, and the one bound the rest of
 * the machinery imposes rather than this policy choosing a number: a deferred
 * retry is published as a fresh wake-up job, and the control plane **discards** a
 * job it dequeues later than `SWARM_MAX_JOB_AGE_MS` (24 h by default) after that
 * job was published — cancelling its dispatch with it ({@link resolveMaxJobAgeMs},
 * `startControlPlaneDispatch`). Scheduling past that window would park a run on a
 * wake-up nothing will honour, so a reset beyond it is waited out as far as it
 * *can* be and the retry budget covers the rest — six attempts, each with a fresh
 * window, span a weekly allowance.
 *
 * Deliberately no longer the flat six hours it was: agy's observed `Resets in
 * 16h39m20s` was clamped to six, which retried the run — and lapsed that machine's
 * `(worker, CLI)` cool-down, computed from this same answer — ten hours before the
 * account had anything left (issue #1013). It is still a ceiling, so a mis-parsed
 * reset cannot hold a machine back indefinitely (issue #981).
 */
const MAX_RETRY_DELAY_MS = Math.max(
	MIN_RETRY_DELAY_MS,
	resolveMaxJobAgeMs() - WAKE_UP_FRESHNESS_MARGIN_MS,
);
/** Backoff when the CLI gave no parseable reset time — likely lands past reset. */
const DEFAULT_RETRY_DELAY_MS = 30 * 60 * 1000;
/**
 * Fire slightly *after* the reported reset so quota is actually back. Exported
 * since issue #980 because the control plane subtracts it when re-expressing an
 * older worker's already-computed `retryDelayMs` as an instant, so that worker's
 * delay is reproduced by this one shared policy rather than by a second one.
 */
export const RETRY_BUFFER_MS = 60 * 1000;

/**
 * TTL the review-dispatch claim is refreshed while an SCM continuation is held
 * pending. The released job carries that claim and therefore never replays the
 * status/webhook dedup path as fresh work.
 */
const PENDING_CONTINUATION_CLAIM_TTL_SEC = Math.ceil(MIN_RETRY_DELAY_MS / 1000) + 120;

/**
 * TTL the same claim is refreshed to while an **eligibility** wait holds it open
 * (issue #780). Derived from that wait's own cadence rather than reusing
 * {@link PENDING_CONTINUATION_CLAIM_TTL_SEC}, which is scaled to the retry floor:
 * the two happen to be equal at the default 5-minute cadence, and only this one
 * stays correct when `SWARM_DEPENDENCY_RECHECK_MS` is raised. Every re-check
 * refreshes it again, so an unbounded `preserved-worker` wait keeps its claim for
 * as long as it waits.
 */
const ELIGIBILITY_CONTINUATION_CLAIM_TTL_SEC =
	Math.ceil(ELIGIBILITY_RECHECK_INTERVAL_MS / 1000) + 120;

/**
 * Budget for the re-check a continuation waits out when another dispatch holds
 * the PR+SHA review-dispatch slot it needs (issue #1019).
 *
 * The wait itself is timed by the *holder's own lease* — the decline carries its
 * remaining TTL ({@link TriggerDecline.retryAfterSec}) — so the ordinary case
 * needs one re-check: the claim cannot outlive its TTL unless its holder is alive
 * and refreshing it, and a Review that fails without delivering now hands the slot
 * back long before then. The budget exists for the case that *is* alive: a holder
 * refreshing across a long wait of its own, which no amount of waiting here will
 * out-sit. Three re-checks, then the collision is reported as a terminal failure
 * naming the slot — which is still the operator's own answer, not the board's.
 */
const MAX_DISPATCH_CLAIM_RECHECKS = 3;
/**
 * The wait when the holder's lease could not be read at all — an unreachable Redis
 * reads exactly like a free slot here, and {@link claimReviewDispatch} declines on
 * it too. Short deliberately: there is no lease to sit out, so this re-checks soon
 * rather than parking the run on a guess.
 */
const DISPATCH_CLAIM_RECHECK_FALLBACK_MS = 30 * 1000;
/**
 * Ceiling on a single claim re-check, one second above the dedup TTL
 * (`DEDUP_TTL_SEC`, `src/triggers/review-dispatch-dedup.ts`): a lease longer than
 * that is one a holder refreshed, and waiting out a refresh in one sitting would
 * spend the whole budget on a single sleep. The margin is what makes the re-check
 * land *after* the lease it waited for rather than on its last second.
 */
const MAX_DISPATCH_CLAIM_RECHECK_MS = 5 * 60 * 1000 + 1000;

/**
 * The coded default agent CLI — used when neither a per-job override nor a phase
 * config names one. Every pipeline phase's own coded default (`DEFAULT_*_CLI` in
 * `src/pipeline/*.ts`) is `claude`, so this is the CLI a defaulted run actually
 * launches; keep it in sync if a phase default ever changes. It resolves the
 * effective engine persisted on the run row (issue #169) and keys the model
 * fallback maps in {@link resolveModel}. Exported so a unit test can assert it
 * stays equal to every phase's coded `DEFAULT_*_CLI`, guarding the drift the
 * "keep in sync" note above warns about (issue #169).
 */
export const DEFAULT_ENGINE: AgentCli = 'claude';

// The default agent wall clock now lives in its own module so a trigger can size
// a lease against it without importing this composition root — re-exported here
// because this is where every existing caller looks for it.
export { DEFAULT_AGENT_TIMEOUT_MS, resolveAgentTimeoutMs };

/** The effective default agent timeout, resolved once at module load. */
const AGENT_TIMEOUT_MS = resolveAgentTimeoutMs();

/**
 * Lease taken when a dispatch is claimed at dequeue (issue #284) — long enough
 * to cover trigger resolution (authoritative board/check re-reads) and worktree
 * provisioning; extended to the phase's own wall-clock timeout the moment the
 * run starts (`markDispatchRunning`).
 */
const DISPATCH_CLAIM_LEASE_MS = 15 * 60 * 1000;
/**
 * Margin past the effective agent timeout before a `running` dispatch's lease
 * is considered dead — the harness's SIGTERM→SIGKILL grace plus headroom for a
 * slow finalize, mirroring the stale-run sweep's margin (`src/api/maintenance.ts`).
 */
const DISPATCH_LEASE_MARGIN_MS = 10 * 60 * 1000;

/**
 * Swallow-and-log dispatch completion — bookkeeping must never fail a settled run.
 * Answers whether this call settled the dispatch, for a caller whose next step is
 * only safe once it is terminal.
 */
async function tryCompleteDispatch(
	dispatchId: string,
	outcome: Parameters<typeof completeDispatch>[1],
): Promise<boolean> {
	try {
		return await completeDispatch(dispatchId, outcome);
	} catch (err) {
		logger.error('Failed to complete dispatch record (lease sweep will repair)', {
			dispatchId,
			outcome,
			error: describeError(err),
		});
		return false;
	}
}

/** Swallow-and-log dispatch failure — see {@link tryCompleteDispatch}. */
async function tryFailDispatch(dispatchId: string, error: string): Promise<void> {
	try {
		await failDispatch(dispatchId, error);
	} catch (err) {
		logger.error('Failed to fail dispatch record (lease sweep will repair)', {
			dispatchId,
			error: describeError(err),
		});
	}
}

export type DeferrableFailure = AgentFailure | { kind: 'delivery' };

/**
 * Turn a deferrable failure into a clamped retry delay. An `aborted` run (the
 * worker's own shutdown killed it — a dev `--watch` restart, a deploy, a
 * graceful SIGTERM/SIGINT) has no "resets at…" hint to parse and needs none:
 * by the time a re-enqueued job is dequeued, the worker that killed it has
 * already finished restarting, so the only reason to wait at all is the same
 * dedup-claim floor a rate-limit retry respects.
 *
 * A `rate-limit` that carries the CLI's own reset instant is scheduled *through*
 * it — the whole point of parsing one — floored at the dedup-claim minimum and
 * bounded by {@link MAX_RETRY_DELAY_MS}, the longest wait a wake-up survives. With
 * no instant at all it takes the flat {@link DEFAULT_RETRY_DELAY_MS} backoff.
 */
export function retryDelayForFailure(failure: DeferrableFailure, now: number): number {
	// A failure type retried automatically (issue #1075) waits exactly the delay its
	// registry entry declares — still bounded by the longest wait a wake-up survives.
	const policy = automaticRetryPolicyFor(failure.kind);
	if (policy) return Math.min(MAX_RETRY_DELAY_MS, policy.delayMs);
	if (
		failure.kind === 'aborted' ||
		failure.kind === 'capacity' ||
		failure.kind === 'delivery' ||
		failure.kind === 'worktree-exists' ||
		failure.kind === 'stalled' ||
		// A commit this machine could not obtain (issue #1018): waiting changes nothing
		// about the machine that failed, and the point of the retry is to reach a
		// *different* one — so it takes the same dedup-claim floor an abort does.
		failure.kind === 'commit-unavailable' ||
		// A provider outage (issue #1274) names no recovery instant; the floor is the
		// shortest wait the issue allows, and the retry budget bounds the rest.
		failure.kind === 'provider-unavailable' ||
		// A timeout has no "resets at…" hint and needs no long wait — the run
		// simply ran long; retry after the same dedup-claim floor as an abort.
		failure.kind === 'timeout'
	)
		return MIN_RETRY_DELAY_MS;
	const raw = failure.retryAfter
		? failure.retryAfter.getTime() - now + RETRY_BUFFER_MS
		: DEFAULT_RETRY_DELAY_MS;
	return Math.min(MAX_RETRY_DELAY_MS, Math.max(MIN_RETRY_DELAY_MS, raw));
}

function deferredPhaseMessage(failure: DeferrableFailure, phase: TriggerPhase): string {
	const policy = automaticRetryPolicyFor(failure.kind);
	if (policy) {
		return `Phase stopped - ${phaseLabel(phase)} — ${policy.label}, retrying automatically in ${Math.round(policy.delayMs / 60_000)}m`;
	}
	switch (failure.kind) {
		case 'aborted':
			return `Phase stopped - ${phaseLabel(phase)} — worker shutdown, deferring retry`;
		case 'capacity':
			return `Phase stopped - ${phaseLabel(phase)} — model at capacity, deferring short retry`;
		case 'delivery':
			return `Phase stopped - ${phaseLabel(phase)} — delivery failed, deferring retry`;
		case 'worktree-exists':
			return `Phase stopped - ${phaseLabel(phase)} — worktree already exists, deferring retry`;
		case 'commit-unavailable':
			return `Phase stopped - ${phaseLabel(phase)} — this worker could not obtain the commit or branch from origin, deferring retry on another worker`;
		case 'provider-unavailable':
			return `Phase stopped - ${phaseLabel(phase)} — SCM/PM provider unavailable (server error), deferring retry`;
		case 'stalled':
			return `Phase stopped - ${phaseLabel(phase)} — response stalled, deferring resume retry`;
		case 'timeout':
			return `Phase stopped - ${phaseLabel(phase)} — timed out, deferring resume retry`;
		default:
			return `Phase stopped - ${phaseLabel(phase)} — rate-limited, deferring retry`;
	}
}

/**
 * The Tier 2 decision for a deferrable failure (issue #503, `docs/CHECKPOINTS.md`):
 * either continue the run from the checkpoint in its preserved checkout, or report
 * which of its limits ended it. When the budget cannot be read, it instead
 * releases the checkout before the ordinary retry. Resolved by {@link resolveCheckpointFallback};
 * `undefined` there means "not a Tier 2 case" and the deferral proceeds exactly as it did before.
 * `continue` carries the run's counters *after* this settle — `charged: false` for a usage-limit
 * stop, which is never charged (issue #1219) and changes no count, though progress it recorded
 * still resets the no-progress streak (issue #1256) — and `exhausted` is only ever a
 * stop attributable to the run itself (a timeout or a stall): `no-progress` when its checkpoint
 * stopped advancing for `pipeline.maxContinuationsWithoutProgress` stops in a row, `ceiling`
 * when a progressing run used every continuation `pipeline.maxContinuations` allows (issue #1256).
 */
type CheckpointFallback =
	| {
			kind: 'continue';
			checkpoint: Checkpoint;
			continuationCount: number;
			progressCount: number;
			noProgressStreak: number;
			charged: boolean;
	  }
	| {
			kind: 'exhausted';
			checkpoint: Checkpoint;
			limit: 'no-progress' | 'ceiling';
			spent: number;
			max: number;
			streak?: number;
	  }
	| { kind: 'release' };

/**
 * Decide whether this deferrable failure becomes a Tier 2 checkpoint continuation.
 *
 * Tier 1 keeps absolute priority — {@link checkpointFallbackApplies} rejects any stop
 * a resumable session can still serve — so this only ever *adds* a path for stops
 * that would otherwise restart the phase from scratch. Everything after that gate is
 * evidence gathering: a parseable checkpoint that names this phase, and the run's
 * remaining continuation budget — which a provider-side stop (a usage limit) never
 * spends and is never ended by (issue #1219).
 *
 * The checkpoint has two sources and one meaning. A federated worker parsed the file
 * on its own host and reported it in the deferral frame (`AgentRunError.checkpoint`,
 * rebuilt by `../router/dispatcher.ts`); the in-process worker reads the checkout it
 * owns. Either way the *divergence* check is deliberately left to the continuation's
 * own gate (`validateCheckpointForContinuation`), which runs on the host that holds
 * the tree — a settle cannot ask git about a worktree on another machine, and a
 * mismatch there is exactly the `checkpoint-divergent` block phase 2 records.
 *
 * A missing run row or DB error reading the count makes the budget unknowable, so this
 * declines continuation and tells the caller to release the checkout before an ordinary retry.
 */
async function resolveCheckpointFallback(
	err: unknown,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	runId: string | undefined,
): Promise<CheckpointFallback | undefined> {
	if (!(err instanceof AgentRunError)) return undefined;
	const wasSessionResume = job.resumeSession === true || job.recoveryMode === 'resume';
	if (!checkpointFallbackApplies(err, wasSessionResume)) return undefined;

	const checkpoint =
		err.checkpoint ??
		tryReadCheckpoint(new GitWorktreeManager(project).worktreePath(trigger.taskId));
	if (!checkpoint) return undefined;
	// A task's checkout is reused across phases, so a checkpoint another phase left
	// behind must not settle this one as continuable — the continuation gate would
	// only block on it (`checkpoint-divergent`) after paying for a dispatch.
	if (checkpoint.phase !== trigger.phase) {
		logger.debug('Ignoring a checkpoint written by another phase — no checkpoint continuation', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			checkpointPhase: checkpoint.phase,
		});
		return undefined;
	}

	if (!runId) return { kind: 'release' };
	let row: Awaited<ReturnType<typeof getRunByIdFromDb>>;
	try {
		row = await getRunByIdFromDb(runId);
	} catch (readErr) {
		logger.error('Failed to read the continuation count — deferring without a continuation', {
			runId,
			error: describeError(readErr),
		});
		return { kind: 'release' };
	}
	const state = {
		previous: row?.checkpoint,
		continuationCount: row?.continuationCount ?? 0,
		progressCount: row?.continuationProgressCount ?? 0,
		noProgressStreak: row?.continuationNoProgressStreak ?? 0,
	};
	// A usage limit is the provider's stop, not the run's (issue #1219): the work is
	// progressing and the account resets at a known time, so it neither spends a
	// continuation nor is ended by a spent budget — the continuation is re-attempted
	// at the reset, on the same count. The budget bounds a run that keeps stopping
	// *on its own* (a timeout, a stall); `MAX_RATE_LIMIT_RETRIES` still bounds this.
	// Its checkpoint still becomes the next charged stop's baseline (`runs.checkpoint`),
	// so progress it recorded resets the streak here — otherwise that baseline would
	// absorb the progress and the next charged stop would be judged a stall (issue #1256).
	if (err.failure.kind === 'rate-limit') {
		return {
			kind: 'continue',
			checkpoint,
			continuationCount: state.continuationCount,
			progressCount: state.progressCount,
			noProgressStreak: checkpointAdvanced(state.previous, checkpoint) ? 0 : state.noProgressStreak,
			charged: false,
		};
	}
	// Issue #1256: the stop is charged to a stall, not merely to a stop — `runs.checkpoint`
	// is the checkpoint this attempt was seeded from, so it is the baseline the new one's
	// progress is judged against on the control plane, whichever host wrote either.
	const verdict = judgeCheckpointContinuation(state, checkpoint, {
		maxContinuations: resolveMaxContinuations(project),
		maxWithoutProgress: resolveMaxContinuationsWithoutProgress(project),
	});
	switch (verdict.kind) {
		case 'no-progress':
			return {
				kind: 'exhausted',
				checkpoint,
				limit: 'no-progress',
				spent: verdict.spent,
				max: verdict.max,
				streak: verdict.streak,
			};
		case 'ceiling':
			return {
				kind: 'exhausted',
				checkpoint,
				limit: 'ceiling',
				spent: verdict.spent,
				max: verdict.max,
			};
		default:
			return {
				kind: 'continue',
				checkpoint,
				continuationCount: verdict.continuationCount,
				progressCount: verdict.progressCount,
				noProgressStreak: verdict.noProgressStreak,
				charged: true,
			};
	}
}

/** Which Tier 2 limit ended the run, phrased for its terminal `error` (issue #1256). */
function continuationExhaustedReason(
	exhausted: Extract<CheckpointFallback, { kind: 'exhausted' }>,
): string {
	return exhausted.limit === 'no-progress'
		? `checkpoint continuation stalled: ${exhausted.streak} consecutive continuation(s) made no progress (limit ${exhausted.max}, pipeline.maxContinuationsWithoutProgress)`
		: `checkpoint continuation ceiling reached (${exhausted.spent} of ${exhausted.max} continuations used, pipeline.maxContinuations)`;
}

async function tryReleaseCheckpointFallbackCheckout(
	project: ProjectConfig,
	taskId: string,
	runId: string | undefined,
): Promise<void> {
	try {
		await new GitWorktreeManager(project).cleanup(taskId);
	} catch (error) {
		logger.error('Tier 2 checkpoint fallback checkout release failed', {
			projectId: project.id,
			taskId,
			runId,
			error: describeError(error),
		});
	}
}

/**
 * The continuation a deferral carries rather than re-derives (issue #1138): the
 * stopped attempt's own, when it was continuing preserved work. Two kinds qualify.
 * `transport-lost`, because the reap reports no exit, session or checkpoint —
 * nothing about the attempt can be re-derived, and the work it was continuing is
 * still on the machine that lost its transport. And `auth` (issue #1502), because a
 * logged-out CLI did no work worth judging: the attempt's own result is no evidence
 * of what its retry should adopt, while the checkout, checkpoint and session it was
 * continuing are still on that machine (the phase keeps the checkout for exactly
 * this, `shouldPreserveForLoginRetry`). Every other deferrable kind reports a result
 * the existing tiers already judge.
 */
function carriedContinuationFor(
	failure: DeferrableFailure,
	job: SwarmJob,
): PreservedContinuationKind | undefined {
	return failure.kind === 'transport-lost' || failure.kind === 'auth'
		? preservedContinuationKind(job)
		: undefined;
}

/**
 * Handle a deferrable {@link AgentRunError} (`rate-limit`, `capacity`, or `aborted`) —
 * `processJob`'s one non-terminal failure path, split out to keep that
 * function's branching within the complexity budget. Returns the
 * `phase-deferred` outcome to return from `processJob`, or `undefined` when
 * the retry budget is exhausted (the caller falls through to its own
 * `phase-failed` logging/return).
 */
function deferAgentRunError(
	failure: DeferrableFailure,
	job: SwarmJob,
	trigger: TriggerResult,
	projectId: string,
	error: string,
	runId: string | undefined,
	agent: Pick<AgentCliResult, 'cli' | 'sessionId'> | undefined,
	checkpointFallback?: CheckpointFallback,
): Extract<JobOutcome, { status: 'phase-deferred' }> | undefined {
	// The Tier 2 bound sits with the other caps rather than in the settle: a run whose
	// Tier 2 verdict ended it — stalled without progress, or at the continuation ceiling
	// (issue #1256) — must fall through to a terminal failure, and the caller names which
	// limit ended the run. Checked first because it is the more specific of the exhausted
	// budgets. A usage-limit stop never reaches it (issue #1219): it is not charged to
	// either limit, so the rate-limit retry cap below is the only one that can end it.
	if (checkpointFallback?.kind === 'exhausted') {
		logger.error(
			`Phase failed - ${phaseLabel(trigger.phase)} — ${
				checkpointFallback.limit === 'no-progress'
					? 'continuation stalled without progress'
					: 'continuation ceiling reached'
			}`,
			{
				projectId,
				phase: trigger.phase,
				taskId: trigger.taskId,
				limit: checkpointFallback.limit,
				continuationsUsed: checkpointFallback.spent,
				max: checkpointFallback.max,
				noProgressStreak: checkpointFallback.streak,
				error,
			},
		);
		return undefined;
	}
	const checkpointContinuation =
		checkpointFallback?.kind === 'continue' ? checkpointFallback : undefined;
	const { attempt, maxRetries, automatic } = retryBudgetFor(failure, job);
	// A charged Tier 2 continuation (issue #1256) is exempt from the retry cap, exactly as
	// an automatic retry (issue #1075) is bounded by its own budget rather than another's:
	// the run's two continuation limits, just judged, are this continuation's bound, and
	// the retry spends no rate-limit attempt (`continuationBudgetCharged`). Without this a
	// configured `pipeline.maxContinuations` above `MAX_RATE_LIMIT_RETRIES` is dead letter.
	// A usage-limit continuation and a Tier 1 resume still spend and check this counter.
	if (checkpointContinuation?.charged !== true && attempt >= maxRetries) {
		logger.error(
			`Phase failed - ${phaseLabel(trigger.phase)} — ${automatic ? 'automatic retry' : 'retry'} budget exhausted`,
			{
				projectId,
				phase: trigger.phase,
				taskId: trigger.taskId,
				attempt,
				error,
			},
		);
		return undefined;
	}

	const retryDelayMs = retryDelayForFailure(failure, Date.now());
	const carriedContinuation = carriedContinuationFor(failure, job);
	// A Resolve problem run keeps nothing to resume (issue #1395): it passes no session id
	// to the CLI and deletes its scratch directory on the way out. Calling it resumable
	// would pin its retry to this machine (`recordPreservedWorker`) to protect state that
	// does not exist, and wait for that machine with no budget.
	const resumable =
		checkpointFallback === undefined &&
		trigger.phase !== 'resolve-problem' &&
		(failure.kind === 'rate-limit' || failure.kind === 'timeout' || failure.kind === 'stalled') &&
		canResumeSessionOnRetry(agent);
	logger.warn(deferredPhaseMessage(failure, trigger.phase), {
		projectId,
		phase: trigger.phase,
		taskId: trigger.taskId,
		attempt,
		retryDelayMs,
		resetHint: 'resetHint' in failure ? failure.resetHint : undefined,
		// Tier 2: this retry re-seeds a fresh session from the checkpoint rather than
		// re-entering the stopped run's own session. A lost transport (issue #1138)
		// instead names the continuation its retry carries.
		continuation: checkpointContinuation?.continuationCount ?? carriedContinuation,
		error,
	});
	return {
		status: 'phase-deferred',
		phase: trigger.phase,
		taskId: trigger.taskId,
		retryDelayMs,
		reason: error,
		attempt,
		runId,
		// A rate-limit or timeout may have interrupted useful work whose reasoning
		// lives in the agent's CLI session (and, for implementer phases, whose
		// partial edits live in the worktree) — resume it instead of redoing it.
		// Every phase and CLI now captures a resumable session id (agent-cli.ts), so
		// this is no longer gated to claude or the PM phases.
		//
		// A `capacity` deferral (Codex "at capacity", Claude 529/overloaded — issue
		// #229) deliberately stays fresh: the provider rejected the request before
		// the model did any work, so there is no partial reasoning or edit to
		// resume, and the captured session id (if any) points at a run that never
		// progressed. Starting fresh matches the pre-existing Codex-capacity
		// contract; only an explicit safety case would justify resuming instead.
		//
		// A Tier 2 continuation is never `resumable` (issue #503): there is no session
		// worth carrying — that is precisely why it fell back to the checkpoint — so the
		// settle drops the captured id and the retry mints a fresh one.
		//
		// Nor is a self-minting CLI's run that never reported a session (issue #1266):
		// Codex rate-limited at start-up has created no thread, and resuming SWARM's own
		// assigned id instead is refused with "no rollout found" — so it persists no id
		// and retries from scratch. A resumable retry resumes the id the CLI reported.
		resumable,
		resumeSessionId: resumable ? agent?.sessionId : undefined,
		checkpoint: checkpointContinuation?.checkpoint,
		continuationCount: checkpointContinuation?.continuationCount,
		continuationProgressCount: checkpointContinuation?.progressCount,
		continuationNoProgressStreak: checkpointContinuation?.noProgressStreak,
		continuationBudgetCharged: checkpointContinuation?.charged || undefined,
		resumeDelivery: failure.kind === 'delivery' || undefined,
		carriedContinuation,
		pmPhaseStarted:
			job.type === 'pm' && (trigger.phase === 'planning' || trigger.phase === 'implementation'),
		failureKind: failure.kind,
		automaticRetry: automatic,
	};
}

/**
 * A control plane that answered a worker's delivery call with a server error (issue
 * #1257) — the message `postDelivery` (`../transport/delivery-client.ts`) throws, which
 * reaches the settle inside a federated worker's terminal frame. A 5xx is the control
 * plane's own passing trouble, not the run's; a 4xx is a refusal an operator acts on.
 */
const CONTROL_PLANE_DELIVERY_SERVER_ERROR = /Control-plane delivery \S+ failed with status 5\d\d\b/;

/**
 * Whether a terminal failure is one a later, unattended attempt would likely get past
 * (issue #1257): a transient stop SWARM already defers, whose own budget has run out,
 * or a control-plane server error during delivery.
 *
 * Three deferrable kinds are left out on purpose. A lost transport is bounded by its
 * own registry entry, which already hands the operator a machine that keeps vanishing;
 * so is a logged-out CLI (issue #1502), whose retries already waited for the login and
 * failed it again; and a commit no eligible machine could obtain will not appear by
 * waiting. Everything else — a refused recovery, a gate refusal, an Implementation with
 * nothing to deliver, an ordinary error — is a failure the operator has to act on, and
 * stays theirs.
 */
function isTransientTerminalFailure(err: unknown, isDeferrable: boolean, error: string): boolean {
	if (isDeferrable) {
		if (err instanceof CommitUnavailableError) return false;
		if (!(err instanceof AgentRunError)) return true;
		return (
			err.failure.kind !== 'transport-lost' &&
			err.failure.kind !== 'commit-unavailable' &&
			err.failure.kind !== 'auth'
		);
	}
	// A federated worker's terminal failure arrives as `kind: 'error'`
	// (`../router/dispatcher.ts`); every typed refusal is excluded by construction.
	const unclassified =
		err instanceof AgentRunError
			? err.failure.kind === 'error'
			: !(
					err instanceof BlockedRecoveryError ||
					err instanceof WorkerIneligibleError ||
					err instanceof DependencyBlockedError
				);
	// An Implementation that found nothing to deliver (issue #1335) is terminal by
	// design, and its message may quote a failed card move's control-plane 5xx — which
	// must not turn it into a retry that would find nothing to change again.
	if (isImplementationNothingToDeliverFailure(error)) return false;
	return unclassified && CONTROL_PLANE_DELIVERY_SERVER_ERROR.test(error);
}

/**
 * Whether a phase failure that is not otherwise classified is an SCM/PM provider's
 * server error (issue #1274, `../lib/provider-errors.ts`) — a 5xx, or a re-typed
 * GraphQL internal error, from any provider call the phase made, not only from its
 * delivery. Shared by both phase failure classifiers (`handlePhaseFailure` here and
 * `classifyDeferrable` in `../transport/assignment-execution.ts`) so the two cannot
 * drift.
 *
 * Every typed failure is left to its own rule, even when it wraps a provider 5xx: an
 * agent run's own classification, a delivery deferral (which resumes delivery rather
 * than re-running the phase), a deliberately terminal delivery refusal (issue #839),
 * a cancellation, a refused recovery, a dependency block, a gate refusal, and a
 * commit this machine could not obtain.
 */
export function isProviderUnavailableFailure(err: unknown): boolean {
	if (
		err instanceof AgentRunError ||
		err instanceof DeliveryDeferredError ||
		err instanceof RunTerminatedError ||
		err instanceof BlockedRecoveryError ||
		err instanceof DependencyBlockedError ||
		err instanceof WorkerIneligibleError ||
		err instanceof CommitUnavailableError ||
		isUnretryableDeliveryFailure(err)
	) {
		return false;
	}
	return isProviderServerError(err);
}

/**
 * Whether the stored run payload records an Implementation branch this run provisioned
 * (issue #1197). The dispatcher writes that premise onto the row only
 * (`persistBranchProvisioned`, `../router/dispatcher.ts`), so the in-flight job of the
 * attempt that provisioned it does not carry it. An unreadable row reads as no branch.
 */
async function storedBranchProvisioned(runId: string | undefined): Promise<boolean> {
	if (!runId) return false;
	try {
		return (await getRunByIdFromDb(runId))?.jobPayload?.implementationBranchProvisioned === true;
	} catch (readErr) {
		logger.warn('Failed to read the run payload for a provisioned branch', {
			runId,
			error: describeError(readErr),
		});
		return false;
	}
}

/**
 * The work a terminal failure leaves for a continuation to pick up (issue #1257), or
 * `undefined` when it leaves none: a checkpoint Tier 2 judged continuable, a delivery
 * whose progress the worktree keeps, a session the stop can resume, or a provisioned
 * Implementation branch. A checkout released before an ordinary retry keeps nothing.
 */
async function preservedWorkOf(
	err: unknown,
	job: SwarmJob,
	trigger: TriggerResult,
	checkpointFallback: CheckpointFallback | undefined,
	runId: string | undefined,
): Promise<PreservedContinuationKind | undefined> {
	// Resolve problem (issue #1395) has no checkout and resumes no session, so its
	// agent's own session id preserves nothing a pinned retry could pick up.
	if (trigger.phase === 'resolve-problem') return undefined;
	if (checkpointFallback?.kind === 'release') return undefined;
	if (checkpointFallback) return 'checkpoint';
	if (err instanceof DeliveryDeferredError) return 'delivery';
	if (
		err instanceof AgentRunError &&
		(err.failure.kind === 'rate-limit' ||
			err.failure.kind === 'timeout' ||
			err.failure.kind === 'stalled') &&
		err.agent?.sessionId
	) {
		return 'session';
	}
	if (trigger.phase !== 'implementation') return undefined;
	if (job.implementationBranchProvisioned === true || (await storedBranchProvisioned(runId))) {
		return 'branch';
	}
	return undefined;
}

/**
 * The one automatic retry of a run about to fail terminally while holding preserved
 * work (issue #1257, `PRESERVED_WORK_RETRY_POLICY`), or `undefined` when the run does
 * not get one: the project turned it off, the run already had it, the failure is one
 * the operator must act on ({@link isTransientTerminalFailure}), or nothing is
 * preserved ({@link preservedWorkOf}).
 *
 * The retry continues the preserved work exactly as the deferral that found it would
 * have — from the checkpoint, the delivery progress or the session — so the settle pins
 * it to the machine holding that work, as Retry now would. It spends no further Tier 2
 * continuation and no rate-limit attempt: it is one attempt beyond those budgets, and a
 * second terminal failure goes to the operator. `reason` is the terminal text the run
 * would otherwise have failed with, so the Queue shows why it is waiting.
 */
async function deferPreservedWorkRetry(
	err: unknown,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	reason: string,
	runId: string | undefined,
	failure: { isDeferrable: boolean; checkpointFallback?: CheckpointFallback },
): Promise<Extract<JobOutcome, { status: 'phase-deferred' }> | undefined> {
	const policy = preservedWorkRetryPolicyFor(project);
	const attempt = job.preservedWorkRetryAttempt ?? 0;
	if (!policy || attempt >= policy.maxAttempts) return undefined;
	if (!isTransientTerminalFailure(err, failure.isDeferrable, reason)) return undefined;
	const { checkpointFallback } = failure;
	const preserved = await preservedWorkOf(err, job, trigger, checkpointFallback, runId);
	if (!preserved) return undefined;

	const retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, policy.delayMs);
	logger.warn(
		`Phase stopped - ${phaseLabel(trigger.phase)} — ${policy.label}, retrying automatically in ${Math.round(retryDelayMs / 60_000)}m`,
		{
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			attempt,
			retryDelayMs,
			preservedWork: preserved,
			error: reason,
		},
	);
	return {
		status: 'phase-deferred',
		phase: trigger.phase,
		taskId: trigger.taskId,
		retryDelayMs,
		reason,
		attempt,
		runId,
		resumable: preserved === 'session',
		resumeSessionId:
			preserved === 'session' && err instanceof AgentRunError ? err.agent?.sessionId : undefined,
		checkpoint:
			checkpointFallback?.kind === 'continue' || checkpointFallback?.kind === 'exhausted'
				? checkpointFallback.checkpoint
				: undefined,
		// A spent budget stays as it is: this retry is outside it.
		continuationCount:
			checkpointFallback?.kind === 'continue' ? checkpointFallback.continuationCount : undefined,
		resumeDelivery: preserved === 'delivery' || undefined,
		pmPhaseStarted:
			job.type === 'pm' && (trigger.phase === 'planning' || trigger.phase === 'implementation'),
		preservedWorkRetry: preserved,
	};
}

/**
 * The note a terminal failure carries once the run has already had its automatic
 * preserved-work retry (issue #1257), so the operator is not left wondering whether
 * SWARM tried again on its own.
 */
function automaticRetryNote(job: SwarmJob): string {
	const retried = job.preservedWorkRetryAttempt ?? 0;
	if (retried === 0) return '';
	return ` — already retried automatically ${retried === 1 ? 'once' : `${retried} times`}, still failing`;
}

/**
 * The retry budget a deferrable failure spends. A failure type retried automatically
 * (issue #1075) is bounded by its own registry entry, on the counter that entry names
 * (`automatic`), so neither earlier rate-limit or timeout deferrals of the same run nor
 * another automatic kind's retries can have spent it (PR #1507 review, F1); every
 * other kind shares the rate-limit counter, with capacity's shorter bound.
 */
function retryBudgetFor(
	failure: DeferrableFailure,
	job: SwarmJob,
): { attempt: number; maxRetries: number; automatic: AutomaticRetryAttemptCounter | undefined } {
	const policy = automaticRetryPolicyFor(failure.kind);
	if (policy) {
		return {
			attempt: job[policy.attemptCounter] ?? 0,
			maxRetries: policy.maxAttempts,
			automatic: policy.attemptCounter,
		};
	}
	return {
		attempt: job.rateLimitRetryAttempt ?? 0,
		maxRetries: failure.kind === 'capacity' ? MAX_CAPACITY_RETRIES : MAX_RATE_LIMIT_RETRIES,
		automatic: undefined,
	};
}

/**
 * Handle a {@link DependencyBlockedError} (issue #330): build the token-free
 * `dependency` deferral while the dependency-recheck budget lasts, or return
 * `undefined` once it's exhausted so the caller falls through to a terminal
 * `phase-failed` that posts the "must be done first" message on the item. Split
 * out of {@link handlePhaseFailure} to keep its branching within budget, mirroring
 * {@link deferAgentRunError}.
 */
function deferDependencyBlock(
	err: DependencyBlockedError,
	job: SwarmJob,
	trigger: TriggerResult,
	projectId: string,
	error: string,
	runId: string | undefined,
): Extract<JobOutcome, { status: 'phase-deferred' }> | undefined {
	const attempt = job.dependencyRecheckAttempt ?? 0;
	if (attempt >= MAX_DEPENDENCY_RECHECKS) {
		logger.error(
			`Phase failed - ${phaseLabel(trigger.phase)} — still blocked after ${attempt} re-checks`,
			{ projectId, phase: trigger.phase, taskId: trigger.taskId, error },
		);
		return undefined;
	}
	logger.info(`Phase deferred - ${phaseLabel(trigger.phase)} — waiting on dependency`, {
		projectId,
		phase: trigger.phase,
		taskId: trigger.taskId,
		attempt,
		retryDelayMs: DEPENDENCY_RECHECK_INTERVAL_MS,
		// Reference *and* source (issue #636): a native relationship and a prose mention
		// gate identically, so the reference alone leaves the operator unable to tell a
		// recorded dependency from this module's reading of someone's sentence — the one
		// of the two that can be wrong. The budget-exhausted `logger.error` above logs
		// `error`, which is `blockedRunMessage`, so it already names both.
		blockers: err.blockers.map((b) => ({ reference: b.reference, source: b.source })),
	});
	return {
		status: 'phase-deferred',
		phase: trigger.phase,
		taskId: trigger.taskId,
		retryDelayMs: DEPENDENCY_RECHECK_INTERVAL_MS,
		reason: error,
		attempt,
		resumable: false,
		dependencyRecheck: true,
		dependencyBlockers: err.blockers.map((b) => ({ reference: b.reference, url: b.url })),
		// The phase was entered (its gate ran) — preserve board dispatch intent so the
		// re-check re-enters the same board-driven phase (Planning since issue #889,
		// Implementation since #330) even though the card never moved.
		pmPhaseStarted:
			job.type === 'pm' && (trigger.phase === 'planning' || trigger.phase === 'implementation'),
		runId,
	};
}

/**
 * Hold a prioritized continuation's dispatch dedup claim open across a wait, so
 * the eventual retry reuses it instead of colliding with it (issue #214). Returns
 * whether this phase *is* such a continuation — i.e. whether the deferral must
 * carry `continuationDispatchClaimed` so the woken handler skips re-claiming.
 *
 * Shared by every wait that defers an already-resolved phase *before it runs* —
 * the two pre-run waits ({@link deferBeforeRun}) and the eligibility gate's
 * ({@link deferWorkerIneligible}, issue #780) — because the claim is taken
 * handler-side, ahead of all of them, and a wait that let it lapse (or that woke
 * inside its TTL without the flag) is refused by its own claim on the way back
 * in. Respond-to-review is a prioritized continuation with no claim of this
 * shape, so it reports `true` and refreshes nothing.
 *
 * `dispatchId` is the dispatch doing the waiting: the resolve-conflicts claim
 * records it as the claim's owner, so the claim ends with this dispatch rather
 * than outliving it (issue #1047).
 */
async function retainContinuationDispatchClaim(
	project: ProjectConfig,
	trigger: TriggerResult,
	ttlSec: number,
	dispatchId: string,
): Promise<boolean> {
	if (!isPrioritizedContinuationPhase(trigger.phase)) return false;
	if (trigger.phase === 'review' || trigger.phase === 'respond-to-ci') {
		// Review and Respond-to-CI share the PR+SHA dispatch slot.
		await refreshReviewDispatchClaim(
			buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
			ttlSec,
		);
	} else if (trigger.phase === 'resolve-conflicts') {
		await refreshConflictResolutionClaim(
			buildConflictResolutionKey(project.repo, trigger.prNumber, trigger.headSha, trigger.baseSha),
			ttlSec,
			dispatchId,
		);
	}
	return true;
}

/**
 * Handle a {@link WorkerIneligibleError} (issue #339): no eligible worker may
 * take this dispatch. Like {@link deferDependencyBlock} this is a wait, not a
 * failure — the gate runs before any worktree or agent, so re-checking is
 * token-free — and it consumes its own bounded budget. Returns `undefined` once
 * that budget is exhausted, so the caller falls through to a terminal
 * `phase-failed` that posts the actionable reason (missing consent, missing
 * enrollment, no capable worker, …) on the item rather than dropping the work.
 *
 * **One reason has no budget** (issue #567): `preserved-worker-unavailable`, where
 * the dispatch continues work preserved on one specific machine and that machine is
 * merely busy or offline. There is nothing to give up on — the state is on disk and
 * the machine will come back — and every terminal outcome available here is worse
 * than waiting: failing the run abandons the work, and any timed fallback is this
 * issue's defect with a delay on it. The wait is unbounded and the operator ends it
 * deliberately with "Reset & restart", which discards the preserved work and frees
 * the phase to run anywhere. A *structural* refusal from that machine still expires
 * normally — the gate only frames "busy/offline" this way.
 *
 * **Nor has `cli-logged-out`** (issue #1500): every machine that could run the phase
 * has its CLI logged out. Waiting costs no tokens, the refusal message names which
 * machine needs which CLI logged in, and failing the run would turn a login a human
 * restores in a minute into lost work — so it waits for the login without limit.
 *
 * **…unless that machine lost its transport under the attempt this dispatch
 * re-attempts** (issue #1141, {@link WorkerIneligibleError.lostTransport}). It stays
 * the same `preserved-worker` wait, but bounded by the window
 * `lostTransportPreservedWaitEndsAt` measures from that loss: a machine that dropped
 * off mid-run may never come back, so once the window passes the caller settles the
 * run failed — keeping its pin, checkpoint and session for "Retry now" — rather than
 * waiting on it forever.
 */
async function deferWorkerIneligible(
	err: WorkerIneligibleError,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	error: string,
	runId: string | undefined,
	dispatchId: string,
): Promise<Extract<JobOutcome, { status: 'phase-deferred' }> | undefined> {
	const projectId = project.id;
	const attempt = job.workerEligibilityRecheckAttempt ?? 0;
	const preservedWorkerWait = err.reason === 'preserved-worker-unavailable';
	const lostTransport = isLostPreservedWorkerWait(err);
	// A logged-out CLI (issue #1500) is the other unbounded wait: its re-checks are
	// token-free, its message names the machine, the CLI and the login that ends it,
	// and the work must wait for that login rather than fail on a budget.
	const cliLoggedOutWait = err.reason === 'cli-logged-out';
	const unbounded = (preservedWorkerWait && !lostTransport) || cliLoggedOutWait;
	const exhausted = lostTransport
		? Date.now() >= err.lostTransport.waitEndsAt.getTime()
		: !unbounded && attempt >= MAX_ELIGIBILITY_RECHECKS;
	if (exhausted) {
		logger.error(
			lostTransport
				? `Phase failed - ${phaseLabel(trigger.phase)} — the machine holding its preserved checkout was not available again within the window after it lost its transport`
				: `Phase failed - ${phaseLabel(trigger.phase)} — no eligible worker after ${attempt} re-checks`,
			{ projectId, phase: trigger.phase, taskId: trigger.taskId, reason: err.reason, error },
		);
		return undefined;
	}
	logger.info(
		preservedWorkerWait
			? `Phase deferred - ${phaseLabel(trigger.phase)} — waiting for the machine holding its preserved checkout`
			: cliLoggedOutWait
				? `Phase deferred - ${phaseLabel(trigger.phase)} — waiting for a CLI login on a worker`
				: `Phase deferred - ${phaseLabel(trigger.phase)} — waiting for an eligible worker`,
		{
			projectId,
			phase: trigger.phase,
			taskId: trigger.taskId,
			attempt,
			retryDelayMs: ELIGIBILITY_RECHECK_INTERVAL_MS,
			reason: err.reason,
			unbounded,
			lostTransport,
			// The message, not only the category — it is what names the machine.
			detail: err.message,
		},
	);
	const deferred: Extract<JobOutcome, { status: 'phase-deferred' }> = {
		status: 'phase-deferred',
		phase: trigger.phase,
		taskId: trigger.taskId,
		retryDelayMs: ELIGIBILITY_RECHECK_INTERVAL_MS,
		reason: error,
		attempt,
		resumable: false,
		workerEligibilityRecheck: true,
		// Bounded or not, it is still the wait for one specific machine (issue #1141).
		preservedWorkerWait,
		workerIneligibilityReason: err.reason,
		// The gate refused before anything ran, so preserve board dispatch intent
		// exactly as the dependency gate does — the re-check must re-enter the same
		// phase even though the card never moved.
		pmPhaseStarted:
			job.type === 'pm' && (trigger.phase === 'planning' || trigger.phase === 'implementation'),
		// The gate refuses before `tryCreateRun`, so a fresh dispatch has no row yet
		// (`runId` is undefined). A retry carries its originating row, which must
		// survive so the next re-check keeps re-using it rather than orphaning it —
		// the same reason a pre-run deferral carries `job.runId`.
		runId: runId ?? job.runId,
	};
	// The handler claimed this phase's dispatch dedup slot before the gate ran, and
	// this wait releases nothing — so hold the claim open and tell the retry to
	// reuse it (issue #780). Without the flag the woken dispatch collides with its
	// own live claim, the handler drops it as a duplicate, and the dispatch settles
	// `completed` with no run row and no error. The fast availability wake (issue
	// #610) makes that certain rather than merely likely, since it fires seconds
	// into the claim's TTL instead of just after it.
	if (
		await retainContinuationDispatchClaim(
			project,
			trigger,
			ELIGIBILITY_CONTINUATION_CLAIM_TTL_SEC,
			dispatchId,
		)
	) {
		deferred.continuationDispatchClaimed = true;
	}
	return deferred;
}

/** Whether this refusal is the bounded wait for a pinned machine that lost its transport (issue #1141). */
function isLostPreservedWorkerWait(err: unknown): err is WorkerIneligibleError & {
	lostTransport: NonNullable<WorkerIneligibleError['lostTransport']>;
} {
	return (
		err instanceof WorkerIneligibleError &&
		err.reason === 'preserved-worker-unavailable' &&
		err.lostTransport !== undefined
	);
}

/**
 * The terminal text once the bounded wait for a lost pinned machine has run out
 * (issue #1141), or `undefined` for every other refusal. Composed here rather than by
 * the gate because it is the consumer that decides the wait is over. The time it
 * names is the wait actually spent — from the loss to now — not a re-check count,
 * which can have been carried in from an earlier wait.
 */
function lostPreservedWorkerExpiredError(err: unknown, job: SwarmJob): string | undefined {
	if (!isLostPreservedWorkerWait(err) || !job.preservedWorkerLostTransportAt) return undefined;
	return preservedWorkerLostTransportExpiredMessage(
		err.lostTransport.worker,
		Date.now() - Date.parse(job.preservedWorkerLostTransportAt),
	);
}

/** Map a classified deferrable failure onto the dispatch record's wait reason. */
function waitReasonForDeferral(kind: DeferrableFailure['kind'] | undefined): DispatchWaitReason {
	const policy = automaticRetryPolicyFor(kind);
	if (policy) return policy.waitReason;
	switch (kind) {
		case 'capacity':
			return 'agent-capacity';
		case 'aborted':
			return 'worker-shutdown';
		case 'timeout':
			return 'timeout';
		case 'stalled':
			return 'stalled';
		case 'delivery':
			return 'delivery';
		case 'worktree-exists':
			return 'worktree-exists';
		case 'commit-unavailable':
			return 'commit-unavailable';
		case 'provider-unavailable':
			return 'provider-unavailable';
		default:
			return 'rate-limit';
	}
}

/**
 * Persist the derived retry payload on the run row too (best-effort): a manual
 * "Retry now" for a legacy row with no dispatch reconstructs from it, and the
 * startup backfill uses it to rebuild lost dispatches.
 */
async function persistRetryPayloadOnRun(runId: string | undefined, job: SwarmJob): Promise<void> {
	if (!runId) return;
	try {
		await updateRunJobPayload(runId, job);
	} catch (err) {
		logger.error('Failed to persist retry payload on run row (continuing)', {
			runId,
			error: describeError(err),
		});
	}
}

/**
 * The dispatch record's wait reason for a deferral. The two token-free
 * re-checks wait on an external condition rather than on a failure, so each
 * reads as its own reason instead of a failure-driven one. A dependency wait is
 * `dependency`, not merge automation's `recheck` (issue #1087): `recheck` reads as
 * a wait on CI, and sent an operator looking at checks for a run that was waiting
 * on an unfinished prerequisite.
 */
function deferralWaitReason(
	outcome: Extract<JobOutcome, { status: 'phase-deferred' }>,
): DispatchWaitReason {
	if (outcome.preservedWorkRetry) return PRESERVED_WORK_RETRY_POLICY.waitReason;
	if (outcome.dependencyRecheck) return 'dependency';
	// Checked first: a preserved-checkout wait is an eligibility re-check too, but it
	// is the one with no budget, and the dispatch row is where an operator sees the
	// difference between "no capable worker" and "waiting for one specific machine".
	if (outcome.preservedWorkerWait) return 'preserved-worker';
	if (outcome.workerEligibilityRecheck) {
		// Which *kind* of eligibility wait (issue #607): a machine that is merely busy
		// or offline reads as `worker-eligibility` — the value such rows already
		// carried — while a refusal only a human can clear (consent, an enrollment, an
		// allowed phase or CLI) reads as `worker-authorization`, because no machine
		// coming online can change that verdict. Timing is identical either way; the
		// row is where an operator sees which wait clears by itself.
		const reason = outcome.workerIneligibilityReason;
		// Checked ahead of that split (issue #988): a cool-down *is* an availability
		// refusal — phase 1/2 classified it so deliberately, and this leaves that
		// classification alone — but "every machine has spent its allowance" and "some
		// machine is merely busy" are different answers to the operator's question, and
		// only the second is helped by looking at the fleet. The row is the only place
		// that difference survives.
		if (reason === 'cli-rate-limited') return 'worker-rate-limited';
		// Likewise ahead of the split (issue #1500): a logged-out CLI is availability-
		// shaped, but "waiting for a login on that machine" is not "waiting for a
		// worker", and the Queue is where the operator learns which one it is.
		if (reason === 'cli-logged-out') return 'worker-cli-logged-out';
		// Resolve problem's owner-privilege rule (issue #1419): its own wait reason, so
		// the Queue can say it waits for an administrator's worker, which a free
		// member-owned machine does not end.
		if (reason === 'admin-owned-worker-required' || reason === 'instance-admin-worker-busy') {
			return 'admin-worker';
		}
		return reason && !isAvailabilityRefusal(reason) ? 'worker-authorization' : 'worker-eligibility';
	}
	return waitReasonForDeferral(outcome.failureKind);
}

/** The attempt counter this deferral consumed — each wait tracks its own (see {@link deferralWaitReason}). */
function deferralAttempt(
	outcome: Extract<JobOutcome, { status: 'phase-deferred' }>,
	next: SwarmJob,
): number {
	if (outcome.dependencyRecheck) return next.dependencyRecheckAttempt ?? 0;
	if (outcome.workerEligibilityRecheck) return next.workerEligibilityRecheckAttempt ?? 0;
	if (outcome.automaticRetry) return next[outcome.automaticRetry] ?? 0;
	if (outcome.preservedWorkRetry) return next.preservedWorkRetryAttempt ?? 0;
	return next.rateLimitRetryAttempt ?? 0;
}

/**
 * Settle a claimed dispatch as `retry-scheduled`: derive the next attempt's
 * payload, persist it durably on the dispatch (the crash-safe retry intent —
 * issue #284), then publish the delayed wake-up. A publish failure is logged,
 * not thrown — the durable record already exists and the reconciler re-publishes
 * it. A dispatch that is no longer claimed (a user cancellation settled it
 * first) is left alone: the cancel wins.
 */
async function settleDispatchRetry(
	dispatch: DispatchRow,
	job: SwarmJob,
	outcome: Extract<JobOutcome, { status: 'phase-deferred' }>,
): Promise<void> {
	const next = deriveRetryJobPayload(job, {
		phase: outcome.phase,
		runId: outcome.runId,
		resumable: outcome.resumable,
		resumeSessionId: outcome.resumeSessionId,
		// Tier 2 (issue #503): the retry adopts the preserved checkout on the strength of
		// the checkpoint rather than a session, so it runs `recoveryMode: 'checkpoint'`
		// with a fresh session id.
		checkpointed: outcome.checkpoint !== undefined,
		resumeDelivery: outcome.resumeDelivery,
		// A lost continuation (issue #1138), or one a logged-out CLI stopped (issue
		// #1502), carries its attempt's own recovery intent; only the first records the
		// loss that bounds the retry's wait for its machine (issue #1141).
		carriedContinuation: outcome.carriedContinuation !== undefined,
		lostTransport: outcome.failureKind === 'transport-lost' || undefined,
		pmPhaseStarted: outcome.pmPhaseStarted,
		continuationDispatchClaimed: outcome.continuationDispatchClaimed,
		dependencyRecheck: outcome.dependencyRecheck,
		dependencyBlockers: outcome.dependencyBlockers,
		workerEligibilityRecheck: outcome.workerEligibilityRecheck,
		automaticRetry: outcome.automaticRetry,
		preservedWorkRetry: outcome.preservedWorkRetry !== undefined,
		branchProvisioned: outcome.preservedWorkRetry === 'branch',
		// A charged checkpoint continuation (issue #1256) spends the run's continuation
		// budget, not the rate-limit counter.
		continuationBudgetCharged: outcome.continuationBudgetCharged,
	});
	await persistRetryPayloadOnRun(outcome.runId, next);
	const updated = await scheduleDispatchRetry(dispatch.id, {
		jobPayload: next,
		availableAt: new Date(Date.now() + outcome.retryDelayMs),
		waitReason: deferralWaitReason(outcome),
		attempt: deferralAttempt(outcome, next),
		// The reason in full, not just its category (issue #567): a gate refusal defers
		// before any run row exists, so the dispatch row is where its message — which
		// names the machine a pinned continuation is waiting for — has to live.
		lastError: outcome.reason,
		runId: outcome.runId,
	});
	if (!updated) {
		logger.debug('Dispatch no longer claimed — skipping retry schedule (cancelled?)', {
			dispatchId: dispatch.id,
			taskId: outcome.taskId,
		});
		return;
	}
	try {
		await publishDispatchWakeUp(updated);
	} catch (err) {
		logger.warn('Failed to publish retry wake-up (reconciler will repair)', {
			dispatchId: dispatch.id,
			error: describeError(err),
		});
	}
}

/**
 * The `phase-deferred` outcome shared by `processJob`'s **pre-run** waits: a
 * claimed dispatch handed back to `pending`, eligible immediately, woken by an
 * event rather than a timer — the task's own checkout freeing (issue #759), the
 * pull request's head branch freeing (issue #850) or a WIP slot freeing (issue
 * #1185) — and spending no attempt, since waiting for one of those is not a
 * failure.
 */
function buildPendingDeferral(
	job: SwarmJob,
	trigger: TriggerResult,
	reason: string,
): Extract<JobOutcome, { status: 'phase-deferred' }> {
	return {
		status: 'phase-deferred',
		phase: trigger.phase,
		taskId: trigger.taskId,
		retryDelayMs: 0,
		reason,
		attempt: job.rateLimitRetryAttempt ?? 0,
		resumable: false,
		pendingDispatch: true,
		// A fresh webhook has no row yet (this defers before `tryCreateRun`); a
		// retry carries its originating row's id, which must survive so the next
		// re-enqueue keeps resetting the same row rather than orphaning it.
		runId: job.runId,
	};
}

/**
 * Hand a claimed dispatch back to `pending` under one of the **pre-run** waits —
 * `processJob`'s deferral path, split out so that function stays within the
 * complexity budget (the file already splits helpers this way), and shared by
 * every caller so each wait behaves exactly like the others rather than
 * re-deriving half of it.
 *
 * The dispatch is returned to `pending` with the caller's `waitReason` and its
 * exact dispatch intent persisted — PM jobs carry `resumePmPhase` so a stale board
 * status cannot deduplicate the resumed phase — and is woken by an event, not a
 * timer (issue #284). Its run row becomes visible immediately. SCM continuations
 * retain their dispatch dedup claim; retaining that claim matters for *every* wait, since a `review` /
 * `respond-to-ci` / `resolve-conflicts` dispatch that let its claim lapse would be
 * refused by it on waking (issue #214) — dropped for a second reason.
 *
 * Returns the deferred outcome plus the now-`pending` row, so a caller that has to
 * close a wake-up race can publish it (null when the dispatch settled elsewhere
 * first — a cancellation, say).
 */
async function deferBeforeRun(
	dispatch: DispatchRow,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	wait: { waitReason: DispatchWaitReason; reason: string; repository?: string },
): Promise<{
	outcome: Extract<JobOutcome, { status: 'phase-deferred' }>;
	pending: DispatchRow | null;
}> {
	const deferred = buildPendingDeferral(job, trigger, wait.reason);

	// Every blocked phase gets a run row now. This makes new Planning and
	// Implementation work visible while it waits, rather than creating a row only
	// after a timer happens to fire.
	// No gate selection here: this defers *before* the eligibility gate runs, so
	// the machine that will execute isn't known yet and the row records the phase's
	// *preferred* target rather than one derived from some host's CLI set (issue
	// #703). The eventual wake-up re-enters `processJob` and resolves the real
	// target through the gate.
	const runId = await tryCreateRun(
		project,
		{ globalDefaults: await loadGlobalDefaults() },
		trigger,
		job,
		dispatch.id,
	);
	if (runId) deferred.runId = runId;

	// Retain a blocked SCM phase's dispatch claim so it can run once woken.
	if (
		await retainContinuationDispatchClaim(
			project,
			trigger,
			PENDING_CONTINUATION_CLAIM_TTL_SEC,
			dispatch.id,
		)
	) {
		deferred.continuationDispatchClaimed = true;
	}

	// Persist the durable wait *before* settling the visible run: the dispatch row
	// is the retry intent, so a crash after this line loses nothing.
	const pendingPayload = derivePreRunPendingPayload(job, {
		phase: trigger.phase,
		runId: deferred.runId,
		resumable: false,
		continuationDispatchClaimed: deferred.continuationDispatchClaimed,
	});
	await persistRetryPayloadOnRun(deferred.runId, pendingPayload);
	const pending = await deferDispatchToPending(dispatch.id, {
		jobPayload: pendingPayload,
		waitReason: wait.waitReason,
		runId: deferred.runId,
		repository: wait.repository,
	});

	// This pre-try/catch path must settle the visible run now. No pre-run wait
	// has a scheduled timestamp: an event, not polling, wakes it.
	//
	// Guarded on `running` — the status `tryCreateRun` left the row in a few lines
	// above, whichever of create/reuse it took — so that this write *loses* to
	// anyone who settled the run in between. The dispatch is already `pending` by
	// now, which is exactly the state board-phase retirement (issue #909) cancels:
	// a card moved again in this window settles the run as `failed` alongside its
	// cancelled dispatch, and without the guard this line would write `deferred`
	// back over it, leaving a retry-pending run with no active dispatch for the
	// startup backfill to re-dispatch as the very phase the card retired.
	await finalizeFailedRun(deferred.runId, deferred, undefined, undefined, 'running');
	return { outcome: deferred, pending };
}

/** Whether this is one of the two board-driven phases — the only ones the WIP limit gates. */
function isBoardTrigger(trigger: TriggerResult): trigger is BoardTriggerResult {
	return trigger.phase === 'planning' || trigger.phase === 'implementation';
}

/**
 * Handle a new ticket's start refused by its repository's WIP limit (issue #1185) —
 * the twin of {@link handleTaskInFlightDeferral}: an event-woken `wip-limit` pending
 * wait with a visible run row naming the tickets in flight, and the repository
 * recorded on the dispatch so a released slot can find it (`promoteWipWaits`).
 *
 * The re-check closes the window the refusal leaves open, as
 * {@link handleTaskInFlightDeferral}'s does: a holder can be released — and promote —
 * between the refusal and this row becoming `pending`, which that promotion cannot
 * see. So the free-slot question is asked again once the wait is durable, and a free
 * slot publishes our own wake-up. The reconciler's sweep stays underneath either way.
 */
async function handleWipLimitDeferral(
	dispatch: DispatchRow,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	holders: readonly WipSlotHolder[],
): Promise<JobOutcome> {
	const limit = resolveWipLimit(project);
	logger.info(`Phase deferred - ${phaseLabel(trigger.phase)} — repository at its WIP limit`, {
		projectId: project.id,
		repository: project.repo,
		phase: trigger.phase,
		taskId: trigger.taskId,
		limit,
		inFlight: holders.map((holder) => holder.taskId),
	});
	const { outcome, pending } = await deferBeforeRun(dispatch, job, trigger, project, {
		waitReason: 'wip-limit',
		reason: wipLimitWaitReason(project.repo, limit, holders),
		repository: project.repo,
	});
	if (pending) {
		try {
			if ((await countWipSlots(project.id, project.repo)) < limit) {
				await publishDispatchWakeUp(pending);
			}
		} catch (err) {
			logger.warn('Could not re-check a wip-limit wait after deferring it', {
				projectId: project.id,
				dispatchId: dispatch.id,
				taskId: trigger.taskId,
				error: describeError(err),
			});
		}
	}
	return outcome;
}

/**
 * Handle a phase whose task has an **earlier** phase that has not settled — the
 * ordinary board-driven progression "Planning finished, the card moved to ToDo".
 * It waits instead of being discarded, which is what keeps the pipeline moving
 * without an operator.
 *
 * Three holds arrive here under one wait reason. A phase *executing* against the
 * shared checkout (issue #759): two phases still never hold `task-<id>` at once,
 * because a deferred dispatch holds no checkout and starts only once nothing is
 * executing for the task. A Planning dispatch that is merely *queued* (issue
 * #761), which only Implementation waits behind, so it cannot overtake the plan it
 * was dispatched to consume. And an in-process holder whose own dispatch has already
 * settled while its job stays parked (issue #858) — the replacement dispatch a "Reset
 * & restart" creates for a run whose worker is gone, which is the *same* phase and so
 * used to be dropped as a duplicate. The stated reason distinguishes the three, since
 * "waiting for that checkout to free" would be a lie about a queued Planning and
 * "already in flight" was a lie about a dispatch nothing is coming back to run.
 *
 * The wake-up comes from the settling phase itself ({@link promoteTaskInFlightWaits},
 * in `processJob`'s `finally`) — every settle path, success or not, so a Planning
 * that fails or defers releases the waiter just as a successful one does. The
 * re-check here closes the one window that ordering leaves open: the holding phase
 * can settle — and promote — between the collision read and this row becoming
 * `pending`, so its promotion would find nothing. Re-read the same composite
 * question after the defer, and publish our own wake-up when the task turned out to
 * be free. That also breaks the mutual defer of two processes claiming two phases of
 * one task within the same few milliseconds, where each sees the other's `leased`
 * row. Either way the reconciler's idempotent republish stays underneath (a
 * `pending` row is wakeable unless it waits on project capacity), so the wait is
 * bounded even if this publish is lost and even if the hold is cancelled rather than
 * settled.
 */
async function handleTaskInFlightDeferral(
	dispatch: DispatchRow,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	hold: TaskHold,
): Promise<JobOutcome> {
	// A holding dispatch whose `phase` was never recorded reads as "another phase",
	// which is exactly what it is known to be: not this one.
	const holding = hold.phase ? `its ${hold.phase} phase` : 'another phase';
	const reason = hold.releasing
		? `Task '${trigger.taskId}' has a settled ${holding} still releasing its checkout — waiting for it to finish`
		: hold.executing
			? `Task '${trigger.taskId}' is running ${holding} — waiting for that checkout to free`
			: `Task '${trigger.taskId}' has ${holding} queued — waiting for it to settle`;
	const holdingState = hold.releasing
		? 'is still releasing'
		: hold.executing
			? 'is running'
			: 'has queued';
	logger.info(
		`Phase deferred - ${phaseLabel(trigger.phase)} — the task ${holdingState} ${holding}`,
		{
			projectId: project.id,
			phase: trigger.phase,
			holdingPhase: hold.phase,
			holdingExecuting: hold.executing,
			holdingReleasing: hold.releasing,
			taskId: trigger.taskId,
		},
	);
	const { outcome, pending } = await deferBeforeRun(dispatch, job, trigger, project, {
		waitReason: 'task-in-flight',
		reason,
	});
	if (pending) {
		try {
			const stillHeld = await findTaskHold(project.id, trigger, dispatch.id);
			// The map check covers the `releasing` hold too, and needs no liveness read to
			// do it: the entry is either still there — so the parked job's own `finally`
			// still owes the promotion — or already gone, which is the settled-in-the-window
			// case this publish exists for.
			if (!stillHeld && !inFlightPhaseByTask.has(trigger.taskId)) {
				await publishDispatchWakeUp(pending);
			}
		} catch (err) {
			logger.warn('Could not re-check a task-in-flight wait after deferring it', {
				projectId: project.id,
				dispatchId: dispatch.id,
				taskId: trigger.taskId,
				error: describeError(err),
			});
		}
	}
	return outcome;
}

/**
 * Hand back the review-verdict reservation a Review took before it ran (issue
 * #235), so a phase that reviewed nothing spends no ledger slot. Shared by the two
 * gates that drop a Review before it runs — the automation-label opt-out, and the
 * PR-scoped hold (issue #850) — so the two cannot drift on what a dropped Review
 * owes back. (The same-phase duplicate drop hands back an owner-fenced form of it,
 * {@link handBackDuplicateReviewClaims}.)
 *
 * Best-effort and logged rather than thrown: the reservation is keyed on the head
 * SHA, so a failed hand-back costs at worst one slot on a commit nothing is going
 * to review again, while throwing here would fail a dispatch that is being settled
 * deliberately.
 */
async function abandonReviewReservation(
	project: ProjectConfig,
	prNumber: string,
	headSha: string,
): Promise<void> {
	try {
		await abandonReviewVerdict({
			projectId: project.id,
			repository: project.repo,
			prNumber,
			headSha,
		});
	} catch (error) {
		logger.warn('Could not abandon skipped Review verdict reservation', {
			projectId: project.id,
			prNumber,
			headSha,
			error: describeError(error),
		});
	}
}

/**
 * Hand the PR+SHA review-dispatch slot back after a Review settled terminally
 * **without delivering a verdict** (issue #1019), so the next attempt — the
 * operator's or the system's — is evaluated on its merits instead of being
 * bounced by the guard against a *duplicate* review.
 *
 * This is the rule the two sibling drop paths already state, applied to the one
 * that did not get it: a Review that consumed nothing must not leave the head
 * unreviewable until the claim's TTL lapses (`handlePullRequestInFlight` above
 * and the automation-label gate in `processJob`). Until now a failed run kept its
 * claim unconditionally, which made the *first* retry inside the five-minute
 * window re-evaluate to `no-trigger` while the second — arriving after the
 * no-trigger settle had handed the claim back — ran. Alternating, with nothing in
 * the report naming the lock.
 *
 * **Two independent reads must both say "nothing was delivered"**, because the
 * agent submits the formal review inside its own run:
 *
 * - the ledger has no `submitted` slot for this exact head — the same durable
 *   record {@link resolveCompletedNoTriggerOutcome} reads, and the authority on
 *   whether a verdict landed (issue #235);
 * - and the failure is not a {@link DeliveryDeferredError}. `runReviewPhase`
 *   raises that one for *any* error once delivery progress exists on disk —
 *   written immediately before `submitReview` — so it is the phase's own
 *   "a review may be out there" signal, and it survives the federated wire
 *   (`src/router/dispatcher.ts` rethrows it from a `delivery` frame). It reaches
 *   a terminal settle only once the retry budget behind it is spent, which is
 *   exactly the case the ledger read alone could misjudge: a review delivered to
 *   the provider whose ledger write never landed. A *cancelled* run carries the
 *   same signal as {@link RunTerminatedError.deliveryStarted}, rebuilt from the
 *   federated worker's `failureKind: 'delivery'` cancelled frame (issue #1053).
 *
 * Fails **closed**, like the claim itself: an unreadable ledger keeps the claim
 * and lets the TTL reap it, rather than risking the duplicate review this whole
 * mechanism exists to prevent.
 */
async function releaseFailedReviewClaim(
	outcome: JobOutcome,
	err: unknown,
	trigger: TriggerResult,
	project: ProjectConfig,
): Promise<void> {
	if (outcome.status !== 'phase-failed' || trigger.phase !== 'review') return;
	if (err instanceof DeliveryDeferredError) return;
	// The same signal, reported through a cancellation (issue #1053).
	if (err instanceof RunTerminatedError && err.deliveryStarted) return;
	await releaseUndeliveredReviewClaim(trigger, project);
}

/**
 * The ledger-gated half of {@link releaseFailedReviewClaim}: release the Review's
 * PR+SHA slot unless the ledger records a `submitted` verdict for this exact head,
 * failing closed when the ledger cannot be read.
 */
async function releaseUndeliveredReviewClaim(
	trigger: TriggerResult,
	project: ProjectConfig,
): Promise<void> {
	if (trigger.phase !== 'review') return;
	try {
		const slot = await getSubmittedReviewSlot({
			projectId: project.id,
			repository: project.repo,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
		if (slot) return;
		logger.info('Failed Review delivered no verdict — releasing its review-dispatch claim', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
		await releaseReviewDispatch(
			buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
		);
	} catch (readErr) {
		logger.warn(
			'Could not establish whether a failed Review delivered a verdict — keeping its claim',
			{
				projectId: project.id,
				prNumber: trigger.prNumber,
				headSha: trigger.headSha,
				error: describeError(readErr),
			},
		);
	}
}

/**
 * Hand the PR+SHA review-dispatch slot back after a Respond-to-CI run was
 * cancelled (issue #1053). Respond-to-CI shares the slot with Review but never
 * submits a review verdict, so the #815 "never after a verdict" rule cannot apply
 * to it. It refreshed the claim to cover its whole wall clock, so without this an
 * operator's Reset or Retry now was declined `dispatch-claim-held` by its own
 * cancelled predecessor for ~35 minutes (live on `rover#344`). The per-PR
 * fix-attempt cap still bounds repeated fixes.
 */
async function releaseCancelledCiFixClaim(
	outcome: JobOutcome,
	trigger: TriggerResult,
	project: ProjectConfig,
): Promise<void> {
	if (outcome.status !== 'phase-failed' || !outcome.cancelled) return;
	if (trigger.phase !== 'respond-to-ci') return;
	logger.info('Cancelled Respond-to-CI — releasing its review-dispatch claim', {
		projectId: project.id,
		prNumber: trigger.prNumber,
		headSha: trigger.headSha,
	});
	await releaseReviewDispatch(
		buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
	);
}

/**
 * Hand back the PR+SHA review-dispatch slot a dispatch's handler took (or reused)
 * when the dispatch is refused before its phase started (issue #1053). The usual
 * cause is a Reset or Terminate cancelling a claimed dispatch
 * (`cancelClaimedDispatch`); the dispatch will never run, and without this its
 * replacement collides with the claim it left behind. The dispatch row is already
 * terminal or gone, so the "terminal first" ordering of the other hand-backs holds.
 * No agent ran, but a Review still goes through the ledger read so the rule stays
 * uniform and fails closed.
 */
async function handBackRefusedDispatchClaim(
	trigger: TriggerResult,
	project: ProjectConfig,
): Promise<void> {
	if (trigger.phase === 'respond-to-ci') {
		await releaseReviewDispatch(
			buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
		);
	} else if (trigger.phase === 'review') {
		await releaseUndeliveredReviewClaim(trigger, project);
	}
}

/**
 * Hand back what a Review dropped as a same-phase duplicate *created* (issue
 * #1105): the PR+SHA dispatch claim and the verdict slot its handler reserved.
 * Without it the slot stayed `pending` behind a settled dispatch, and a webhook
 * Review racing the unreviewed-PR sweep's dispatch for the same head ended with
 * neither running — the sweep's handler found the claim taken — and the PR
 * unreviewed (`under-control-mobile#115`).
 *
 * - **Called only once the dispatch is confirmed settled.** This dispatch already
 *   recorded its resolution (`task_id`, `phase = 'review'`); until it is terminal,
 *   `findExecutingDispatchForTask` reports it as an executing Review to whichever
 *   dispatch takes the freed claim next, which would then be dropped as a
 *   duplicate in turn. The caller hands back only when its own completion settled
 *   the dispatch; otherwise the claim's TTL reaps the claim and the slot is left
 *   `pending` under a dispatch the lease sweep settles, which the reservation's
 *   recovery (#857) and the unreviewed-PR sweep read as recoverable.
 * - **Only a slot this evaluation reserved** (`verdictSlotReserved`). The writer
 *   answers `reused` for any non-abandoned same-head row, so `reserved` proves
 *   nothing at this head relied on a slot, and the hand-back restores exactly the
 *   pre-evaluation state. A `reused` slot may belong to a same-head Review still
 *   running — a running Review does not refresh its claim, so a sibling event past
 *   the claim's TTL can reach the reservation — and abandoning it would make that
 *   Review's verdict write miss and open the head to a duplicate. A reused slot
 *   this drop leaves behind is `pending` under a settled dispatch, which the
 *   reservation's own recovery (#857) and the sweep both read as recoverable.
 * - **Only what this dispatch still owns.** Its evaluation may have finished long
 *   before this drop — the claim lapses after five minutes — and in between a later
 *   dispatch can re-claim the key and re-point the same-head `pending` slot to
 *   itself (`reserveReviewVerdict`). So both hand-backs are fenced on this
 *   dispatch's id: the claim is deleted only while it still carries this
 *   dispatch's token ({@link releaseReviewDispatchHeldBy}), and the slot is
 *   abandoned only while it is still owned by this dispatch
 *   ({@link abandonReviewVerdictOwnedBy}). A later owner's claim and slot survive.
 *
 * Both calls are best-effort and never throw. This dispatch never ran, so it
 * cannot have posted a verdict either.
 */
async function handBackDuplicateReviewClaims(
	trigger: TriggerResult,
	project: ProjectConfig,
	dispatchId: string,
): Promise<void> {
	if (trigger.phase !== 'review' || !trigger.verdictSlotReserved) return;
	const { prNumber, headSha } = trigger;
	try {
		await abandonReviewVerdictOwnedBy(
			{ projectId: project.id, repository: project.repo, prNumber, headSha },
			dispatchId,
		);
	} catch (error) {
		logger.warn('Could not abandon duplicate Review verdict reservation', {
			projectId: project.id,
			prNumber,
			headSha,
			dispatchId,
			error: describeError(error),
		});
	}
	await releaseReviewDispatchHeldBy(
		buildReviewDispatchKey(project.repo, prNumber, headSha),
		reviewDispatchClaimOwner(dispatchId),
	);
}

/**
 * Handle a phase whose **pull request** already has a phase mid-flight writing to
 * its head branch (issue #850). The contended artifact here is the pull request,
 * not a checkout: the four PR-driven phases carry deliberately distinct suffixed
 * task ids so they can run alongside each other, which is exactly why
 * `task-in-flight` cannot see this collision — and three of them commit and push to
 * the same branch, so the second one's push cannot fast-forward and its whole agent
 * run is discarded (~18 minutes, live on `rover#101`).
 *
 * The verdict depends on the asking phase, because the two are not the same
 * problem:
 *
 * - **A writing phase defers** as `pr-in-flight` and is woken when the holder
 *   settles ({@link promotePullRequestInFlightWaits}, from `processJob`'s `finally`
 *   — every settle path, success or not). Its work is still wanted; it just has to
 *   push onto the head the holder leaves behind. The stated reason names the *pull
 *   request*, since "waiting for that checkout to free" would be a lie — the two
 *   phases hold different checkouts.
 * - **A Review is dropped.** It is pinned to a head SHA, so deferring it would wake
 *   it to review a commit the writer has already replaced. The re-review for the
 *   commit the writer actually pushes is already covered — `scheduleFollowUpReview`
 *   for Respond-to-review, the new head's own `checks` event for Respond-to-CI and
 *   Resolve-conflicts, `src/dispatch/ci-no-fix-recovery.ts` for a `no-fix`
 *   conclusion — so nothing is lost, while a Review that ran here would review a
 *   head about to vanish, announce itself as a re-review, and spend one of the three
 *   permitted verdict slots (issue #235) doing it.
 *
 * Only writers hold and only while executing, so this can never deadlock: a Review
 * neither holds nor waits, and a deferred writer lands back in `pending`, which the
 * read does not count. The post-defer re-check closes the same-instant window
 * exactly as {@link handleTaskInFlightDeferral}'s does.
 */
async function handlePullRequestInFlight(
	dispatch: DispatchRow,
	job: SwarmJob,
	trigger: PullRequestTrigger,
	project: ProjectConfig,
	hold: PullRequestHold,
): Promise<JobOutcome> {
	const holding = `its ${hold.phase} phase`;

	if (trigger.phase === 'review') {
		const reason = `Pull request #${trigger.prNumber} has ${holding} writing to branch '${trigger.prBranch}', which replaces the head '${trigger.headSha}' this review is pinned to`;
		logger.info('Phase skipped — a writing phase holds this pull request', {
			projectId: project.id,
			phase: trigger.phase,
			holdingPhase: hold.phase,
			taskId: trigger.taskId,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
		// Hand back every handler-side claim this dispatch took, exactly as the
		// automation-label gate does for a phase that consumed nothing. Releasing the
		// PR+SHA dispatch slot re-opens *this* head to a later Review — deliberately:
		// no review was submitted for it, so the claim's "never hand it back once a
		// verdict landed" rule does not apply, and a writing phase that ends up pushing
		// nothing (a failed Resolve-conflicts, a `pushed-back` response) leaves this head
		// as the PR's real one, which a retained claim would make unreviewable until its
		// TTL lapsed.
		await releaseReviewDispatch(
			buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
		);
		// The acceptance criterion this whole branch exists for: no ledger slot spent.
		await abandonReviewReservation(project, trigger.prNumber, trigger.headSha);
		// A dispatch that already waited for something else (project capacity, a worker)
		// carries the run row of that wait; leaving it `deferred` behind a terminal
		// dispatch would have the startup backfill resurrect it, so it is finalized with
		// the stated reason — the same trade-off the `skipped-duplicate` branch makes,
		// and the reason text is what tells an operator this was a deliberate skip
		// rather than a broken run.
		if (job.runId) {
			await finalizeRun(job.runId, { status: 'failed', error: reason });
		}
		await tryCompleteDispatch(dispatch.id, 'skipped-pr-in-flight');
		return { status: 'skipped-in-flight', phase: trigger.phase, taskId: trigger.taskId };
	}

	const reason = `Pull request #${trigger.prNumber} has ${holding} writing to branch '${trigger.prBranch}' — waiting for it to settle`;
	logger.info(
		`Phase deferred - ${phaseLabel(trigger.phase)} — the pull request has ${holding} writing to it`,
		{
			projectId: project.id,
			phase: trigger.phase,
			holdingPhase: hold.phase,
			taskId: trigger.taskId,
			prNumber: trigger.prNumber,
		},
	);
	const { outcome, pending } = await deferBeforeRun(dispatch, job, trigger, project, {
		waitReason: 'pr-in-flight',
		reason,
	});
	if (pending) {
		try {
			const stillHeld = await findPullRequestHold(
				project.id,
				pullRequestRefForTrigger(project, trigger),
				dispatch.id,
			);
			if (!stillHeld) await publishDispatchWakeUp(pending);
		} catch (err) {
			logger.warn('Could not re-check a pr-in-flight wait after deferring it', {
				projectId: project.id,
				dispatchId: dispatch.id,
				prNumber: trigger.prNumber,
				error: describeError(err),
			});
		}
	}
	return outcome;
}

/**
 * Which phase currently holds each task's checkout in *this* worker process,
 * keyed by the worktree task id a phase provisions (`task-<id>`,
 * `src/worker/git-worktree-manager.ts`).
 *
 * A single drag of a board card fires two `projects_v2_item` webhooks
 * (`reordered` + `edited`), which arrive as two jobs. The Redis dedup
 * (`src/triggers/pm-status-dedup.ts`) collapses them only while its short TTL is
 * live; a duplicate that waits in the queue longer than that TTL — stuck behind
 * other multi-minute phase runs — re-passes the dedup once its key has expired
 * and re-dispatches the *same* phase for the *same* task while the first run is
 * still in flight. That second run's `provision()` then collides on the
 * existing `task-<id>` worktree and fails the (redundant) job with a hard
 * "worktree already exists" error, even though the original run completes fine.
 *
 * This guard closes that window at the worktree's own granularity: nothing is
 * dispatched into a task another phase is executing against. The check-and-set is
 * synchronous — no `await` between {@link Map.get} and {@link Map.set}, which is
 * why the durable leg beside it ({@link findExecutingDispatchForTask}) is awaited
 * *before* that pair — so BullMQ concurrency can't interleave two callers past it.
 * It intentionally does *not* touch a stale worktree left by a previous crashed
 * process (that's not in this map); reclaiming those is issue #99's job, and
 * surfacing the collision they still cause is issue #98's.
 *
 * **It records the phase, not just the task, because a shared `taskId` across
 * sequential phases is expected rather than a smell** (issue #759). Planning and
 * Implementation *must* share one id: they work in the same `task-<id>` checkout on
 * the same `issue-<n>` branch, so giving Planning its own would put the plan
 * somewhere Implementation does not read (issue #498, ai/RULES.md §2). The
 * PR-driven phases suffix theirs (`<pr>-respond`, `<pr>-conflicts`, `<pr>-ci` —
 * `src/triggers/handlers/respond-to-review.ts`) for the opposite reason: they run
 * *alongside* a Review holding `task-<pr>`. So same task + same phase is a repeated
 * delivery and is dropped; same task + a *different* phase is the pipeline
 * advancing, and waits (`task-in-flight`) until the checkout frees.
 *
 * **It records the holding dispatch too, because the entry can outlive it** (issue
 * #858). This map is only a *supplement* to the durable reads beside it, covering the
 * window in which a freshly `leased` dispatch has no task/phase recorded yet — and it
 * is cleared in `processJob`'s `finally`, which for a control-plane dispatch is only
 * when the awaited worker result arrives. A dispatch cancelled while its job is parked
 * — every "Reset & restart" of a run whose worker is gone
 * (`src/dispatch/run-reset.ts`) — therefore leaves the entry standing long after the
 * dispatch it describes went terminal, and the replacement dispatch created inside
 * that window was misread as a repeated delivery and dropped. Recording the id is what
 * lets {@link claimTaskForPhase} tell a live claim from one nothing is coming back to
 * release.
 */
const inFlightPhaseByTask = new Map<string, InFlightPhase>();

/**
 * The dispatch attempts this process is executing: dispatch id → the `wakeSeq` the
 * claim returned (issue #1208).
 *
 * `claimDispatch` lets the lease's own owner re-claim a `leased` row, and the router is
 * one owner running wake jobs concurrently, so two wake jobs for one dispatch can both
 * claim it. Every hand-back from `leased`/`running` to a wakeable state bumps
 * `wake_seq` and the claim never does, so the same `(id, wakeSeq)` is **one attempt
 * delivered twice** — the second copy is dropped — while a higher `wakeSeq` is that
 * dispatch's next attempt, which {@link claimTaskForPhase} makes wait for the earlier
 * one to release the checkout. In-process is enough: another owner's lease is refused
 * by the claim itself, and the router is the queue's only consumer.
 */
const executingDispatchAttempts = new Map<string, number>();

/** The in-process holder of one task's checkout: which phase, and on which dispatch. */
interface InFlightPhase {
	phase: TriggerPhase;
	/** The dispatch this entry was taken for — see the map's own note (issue #858). */
	dispatchId: string;
}

/** What is keeping a phase out of this task's shared checkout, if anything. */
interface TaskHold {
	/** The holding phase — `null` when that row recorded none, which reads as "some other phase". */
	phase: string | null;
	/** False when the holding phase is merely *queued* rather than executing (issue #761). */
	executing: boolean;
	/**
	 * True when the hold comes from an in-process entry whose own dispatch has already
	 * settled (issue #858): the phase is no longer claimable there, so a same-phase
	 * collision is a *replacement* waiting for the parked job to release the checkout,
	 * not a repeated delivery to drop. Also true when the in-process holder is an
	 * earlier attempt of the claiming dispatch itself (issue #1208). Never true for a
	 * durable hold, which reads `leased`/`running` rows only — a cancelled dispatch
	 * already stops holding those.
	 */
	releasing: boolean;
}

/**
 * The durable half of the in-flight guard: what the dispatch table says is holding
 * this task, independent of which worker the dispatch was routed to. Shared by the
 * claim and by the post-defer re-check so both ask exactly the same question.
 *
 * Two reads, in this order:
 *
 * 1. **A phase executing against the shared checkout** (issue #759) — any phase
 *    waits behind that, because two of them would collide on `task-<id>`.
 * 2. **A non-terminal Planning dispatch** (issue #761) — asked *only* by
 *    Implementation. A queued Planning owns no checkout, so leg 1 cannot see it,
 *    but Implementation was dispatched to consume the plan it has not produced yet
 *    and must not overtake it. Every other phase returns at the guard on the line
 *    below and pays nothing.
 *
 * The asymmetry is the whole design: Planning never asks whether an Implementation
 * is queued, so the relationship has no mirror and no order over the pair has to be
 * derived at claim time (which is what PR #760's symmetric attempts could not do).
 * A yielding Implementation lands back in `pending`, which leg 1 does not count, so
 * two dispatches can never defer to each other.
 *
 * Both reads **fail open**: a read error is logged and treated as *no* hold, because
 * failing closed would turn a DB hiccup back into the drop-or-stall this guard
 * exists to remove, and the provision-time worktree-lease gate (issues #367/#427) is
 * still underneath.
 */
async function findTaskHold(
	projectId: string,
	trigger: TriggerResult,
	dispatchId: string,
): Promise<TaskHold | undefined> {
	try {
		const executing = await findExecutingDispatchForTask(projectId, trigger.taskId, dispatchId);
		if (executing) return { phase: executing.phase, executing: true, releasing: false };
	} catch (err) {
		logger.warn('Could not read the executing dispatch for this task (assuming none)', {
			projectId,
			taskId: trigger.taskId,
			phase: trigger.phase,
			error: describeError(err),
		});
	}
	if (trigger.phase !== 'implementation') return undefined;
	try {
		const planning = await findActivePlanningDispatchForTask(projectId, trigger.taskId, dispatchId);
		if (planning) return { phase: 'planning', executing: false, releasing: false };
	} catch (err) {
		logger.warn('Could not read the queued planning dispatch for this task (assuming none)', {
			projectId,
			taskId: trigger.taskId,
			error: describeError(err),
		});
	}
	return undefined;
}

/**
 * Whether the in-process entry holding this task still describes a *live* claim
 * (issue #858).
 *
 * `processJob`'s `finally` clears the entry, and for a control-plane dispatch that is
 * only when the awaited worker result arrives — so a dispatch cancelled while its job
 * is parked (a "Reset & restart" of a run whose worker is gone) leaves the entry
 * standing for as long as the router takes to give up on the parked job
 * (`src/router/dispatch-cancellation.ts`, `src/router/transport-loss-reaper.ts`). The
 * replacement dispatch created inside that window is not a repeated delivery, and
 * dropping it as one left the run terminal after Reset had already reported a restart.
 *
 * Fails **closed**, unlike the two durable hold reads beside it. They fail open because
 * a phantom hold would stall a dispatch this guard exists to keep moving; here the
 * asymmetry runs the other way — a phantom *release* would let a phase that genuinely
 * is executing be re-run, which is what issue #759's guard exists to prevent. An
 * unreadable row therefore keeps today's verdict.
 */
async function isInFlightHolderLive(holder: InFlightPhase): Promise<boolean> {
	try {
		const dispatch = await getDispatchById(holder.dispatchId);
		// A row that is gone — its project was deleted and the cascade took it — holds
		// nothing either.
		if (!dispatch) return false;
		return ACTIVE_DISPATCH_STATES.includes(
			dispatch.state as (typeof ACTIVE_DISPATCH_STATES)[number],
		);
	} catch (err) {
		logger.warn('Could not read the dispatch holding this task in flight (assuming it is live)', {
			dispatchId: holder.dispatchId,
			phase: holder.phase,
			error: describeError(err),
		});
		return true;
	}
}

/**
 * The pull request a phase acts on, keyed exactly as the PR-scoped hold reads it
 * (issue #850).
 */
interface PullRequestRef {
	repository: string;
	prNumber: string;
}

/** The trigger results that carry a pull request — the four PR-driven phases. */
type PullRequestTrigger = Extract<TriggerResult, { prNumber: string; prBranch: string }>;

/**
 * The PR-driven half of a trigger, or `undefined` for a board-driven phase — and for
 * Resolve problem (issue #1395), which may *name* its failed run's pull request but
 * never acts on it, so it must hold nothing keyed on one.
 */
function pullRequestTrigger(trigger: TriggerResult): PullRequestTrigger | undefined {
	return trigger.phase !== 'resolve-problem' && 'prNumber' in trigger ? trigger : undefined;
}

/**
 * The pull request this dispatch acts on, or `undefined` for a board-driven phase
 * (issue #850). `project.repo` is the **job-scoped** repository (see `processJob`'s
 * own comment on that read), which is what `runs.repository` records too, so the
 * hold key and the phase's actual repository cannot drift.
 */
function pullRequestRefForTrigger(
	project: ProjectConfig,
	trigger: TriggerResult,
): PullRequestRef | undefined {
	const pr = pullRequestTrigger(trigger);
	return pr ? { repository: project.repo, prNumber: pr.prNumber } : undefined;
}

/** What a claim resolved, for the two writers that normalize it onto the row. */
function dispatchResolutionFor(project: ProjectConfig, trigger: TriggerResult): DispatchResolution {
	return {
		// Never task-keyed (issue #1395): see `DispatchResolution.taskId`.
		taskId: trigger.phase === 'resolve-problem' ? null : trigger.taskId,
		phase: trigger.phase,
		pullRequest: pullRequestRefForTrigger(project, trigger),
	};
}

/** What is keeping a phase off this pull request's head branch, if anything. */
interface PullRequestHold {
	/**
	 * The holding phase — always one of {@link BRANCH_WRITING_PHASES}, unlike
	 * {@link TaskHold}'s, which may be null. The read matches a *named* writing phase
	 * only: the verdict here turns on which phase holds the pull request, so a row
	 * whose phase was never recorded cannot be assumed to be a writer.
	 */
	phase: string;
}

/**
 * The durable PR-scoped hold beside the task one: which phase is mid-flight
 * writing to this pull request's head branch (issue #850). Shared by the claim and
 * by the post-defer re-check so both ask exactly the same question, and answering
 * `undefined` with no read at all for a board-driven phase, which carries no pull
 * request and pays nothing.
 *
 * **Fails open**, exactly as {@link findTaskHold} does: a read error is logged and
 * treated as *no* hold, because failing closed would turn a DB hiccup into the
 * dropped or stalled dispatch this guard exists to remove — and phase 2/2's
 * delivery-time report of a branch that moved is still underneath it.
 */
async function findPullRequestHold(
	projectId: string,
	ref: PullRequestRef | undefined,
	dispatchId: string,
): Promise<PullRequestHold | undefined> {
	if (!ref) return undefined;
	try {
		const writing = await findExecutingWritingDispatchForPullRequest(
			projectId,
			ref.repository,
			ref.prNumber,
			dispatchId,
		);
		// `writing.phase` is non-null by construction (the read filters on the writing
		// phases by name); the guard is what that guarantee looks like against a column
		// the schema types nullable, and it fails open like everything else here.
		if (writing?.phase) return { phase: writing.phase };
	} catch (err) {
		logger.warn('Could not read the writing dispatch for this pull request (assuming none)', {
			projectId,
			repository: ref.repository,
			prNumber: ref.prNumber,
			error: describeError(err),
		});
	}
	return undefined;
}

/**
 * Claim what the phase about to run needs — this task's checkout (issue #759) and
 * the pull request it writes to (issue #850) — or report what is already holding
 * one of them.
 *
 * Three legs. Every read that needs an `await` is done first, so the in-memory
 * check-and-set pair below stays synchronous:
 *
 * 1. The task record ({@link findTaskHold}) — what makes the verdict independent of
 *    which worker the dispatch was routed to, which the in-memory map alone never
 *    was ("already running in *this* worker").
 * 2. The pull request ({@link findPullRequestHold}) — the artifact the four
 *    PR-driven phases contend for, which the task key cannot see because those
 *    phases carry deliberately distinct suffixed ids. Read only when the task is
 *    free, since a task hold already defers this dispatch and keeps reporting
 *    today's reason.
 * 3. The **in-process** map, read and written with nothing awaited in between,
 *    which is what closes the same-process BullMQ-concurrency window the durable
 *    reads cannot: two jobs claimed milliseconds apart are both `leased` with no
 *    `phase` recorded yet.
 *
 * The map deliberately keeps winning over the durable holds, exactly as before
 * #850: it is the most specific answer this process has ("that phase is running
 * here, now"), and both orders defer either way — only the reported reason differs.
 * The task hold in turn keeps precedence over the PR hold, so today's
 * `skipped-duplicate` verdict is untouched.
 *
 * What *is* no longer assumed is that a map hit is necessarily a live claim (issue
 * #858). The entry outlives its own dispatch whenever that dispatch is cancelled under
 * a parked job, so a same-phase hit whose holding dispatch has already settled reports
 * `releasing` and the caller makes the collision **wait** instead of dropping it. The
 * hold itself is not weakened: it still refuses the claim, so two attempts can never
 * run against one checkout. A holder on the claiming dispatch's own id is always an
 * earlier attempt of it (issue #1208 — `processJob` drops a second delivery of the
 * same attempt), so it reports `releasing` without the liveness read, which would
 * only see this attempt's own claim.
 *
 * The verdict is discriminated rather than a bare hold because the two kinds settle
 * differently, and because both refusals return *before* the map entry is taken —
 * which is what keeps a refusal from leaking an entry `processJob`'s `finally` would
 * never clear.
 */
async function claimTaskForPhase(
	project: ProjectConfig,
	trigger: TriggerResult,
	dispatchId: string,
): Promise<
	| { claimed: true }
	| { claimed: false; kind: 'task'; hold: TaskHold }
	| { claimed: false; kind: 'pull-request'; hold: PullRequestHold; trigger: PullRequestTrigger }
> {
	// Peeked *before* the durable reads so the holder verification rides awaits this
	// function already pays for; the authoritative map read is the one inside the
	// synchronous window below.
	const peeked = inFlightPhaseByTask.get(trigger.taskId);
	const durableHold = await findTaskHold(project.id, trigger, dispatchId);
	const prTrigger = pullRequestTrigger(trigger);
	const prHold = durableHold
		? undefined
		: await findPullRequestHold(project.id, pullRequestRefForTrigger(project, trigger), dispatchId);
	// Only the *same*-phase collision is dropped rather than deferred, so only it is
	// worth one row read (issue #858); every other caller pays nothing. A holder on this
	// very dispatch is skipped too: the row it would read is this attempt's own claim.
	const peekedReleasing =
		peeked !== undefined && peeked.phase === trigger.phase && peeked.dispatchId !== dispatchId
			? !(await isInFlightHolderLive(peeked))
			: false;
	// Synchronous from here to the `set` below.
	const holding = inFlightPhaseByTask.get(trigger.taskId);
	if (holding !== undefined && holding.dispatchId === dispatchId) {
		// An earlier attempt of this same dispatch (issue #1208) — `processJob` already
		// dropped a second delivery of *this* attempt, so a same-id holder is one that
		// settled and is still releasing the checkout in its `finally`, or a parked job a
		// stale takeover replaced. Whatever its phase, this attempt waits for it.
		return {
			claimed: false,
			kind: 'task',
			hold: { phase: holding.phase, executing: false, releasing: true },
		};
	}
	if (holding !== undefined) {
		// The verdict above belongs to the entry we peeked. A different entry now means
		// the holder changed under us, which is a live claim by definition — and an entry
		// that appeared between the peek and here is the same-process concurrency window
		// this map exists for, so it stays a live claim too.
		const releasing = peekedReleasing && holding.dispatchId === peeked?.dispatchId;
		return {
			claimed: false,
			kind: 'task',
			hold: { phase: holding.phase, executing: !releasing, releasing },
		};
	}
	if (durableHold) return { claimed: false, kind: 'task', hold: durableHold };
	// `prHold` is resolved only from a trigger carrying a pull request, so the
	// narrowed trigger the PR verdict needs necessarily exists here.
	if (prHold && prTrigger)
		return { claimed: false, kind: 'pull-request', hold: prHold, trigger: prTrigger };
	inFlightPhaseByTask.set(trigger.taskId, { phase: trigger.phase, dispatchId });
	return { claimed: true };
}

/**
 * Resolve the model for a phase, walking a four-tier fallback chain (most to
 * least specific):
 *
 *   per-phase model → project `agents.defaults[cli]` → global
 *   `agents.defaults[cli]` (`globalDefaults`, the DB-backed app settings,
 *   `src/config/app-settings.ts`) → coded `DEFAULT_MODEL_PER_CLI[cli]`.
 *
 * The per-phase CLI may itself be undefined (meaning the pipeline phase's own
 * coded default); when so, `'claude'` is used only to key the defaults maps and
 * the coded fallback — the *actual* phase CLI is resolved pipeline-side.
 */
function resolveModel(
	project: ProjectConfig,
	globalDefaults: AgentDefaults | undefined,
	phaseCli?: AgentCli,
	phaseModel?: string,
): string {
	if (phaseModel) return phaseModel;
	const cli = phaseCli ?? DEFAULT_ENGINE;
	return project.agents?.defaults?.[cli] ?? globalDefaults?.[cli] ?? DEFAULT_MODEL_PER_CLI[cli];
}

/**
 * Check whether a Planning **run** completed for this task — a failed or
 * deferred attempt does not count (issue #247). The history lookup is
 * best-effort: an error assumes planning occurred so dispatch keeps using the
 * established Implementation config rather than changing behavior on a DB hiccup.
 */
async function wasPrecededByPlanning(projectId: string, taskId: string): Promise<boolean> {
	try {
		return await hasCompletedRunForTask(projectId, taskId, 'planning');
	} catch (err) {
		logger.error('Failed to check for a prior planning run (assuming planned)', {
			projectId,
			taskId,
			error: describeError(err),
		});
		return true;
	}
}

/**
 * Whether the item an Implementation dispatch is for holds a plan — the question
 * `agents.implementationUnplanned` is selected by (`phaseAgentConfig`,
 * `./target-policy.ts`). The unplanned variant is for an item that genuinely
 * reached Implementation with nothing planned behind it, so anything that *is*
 * planned has to answer yes here, however its plan was produced.
 *
 * Three signals, board-side first, run history last (issue #992):
 *
 * - **The `planned` label on the card** ({@link hasPlannedLabel}) — the canonical
 *   provider-visible marker for "this item holds a plan" (issue #737), written by
 *   every completed Planning run (`applyPlannedLabel`, a hard step no failed run
 *   reaches) *and* by the split that hands a child its parent's plan
 *   (`markSplitChildPlanned`). Free: the board read that resolved it is the
 *   trigger's own authoritative re-read, already on `trigger.workItem`, so this
 *   costs no extra board call and honours the one-card lookup budget (issue #735).
 * - **A validated preplan marker in the card's description** — the plan itself,
 *   for the narrow case where the label write was swallowed but the marker landed
 *   (`markSplitChildPlanned`'s two failure branches). Deterministic and fail-closed:
 *   a missing, malformed, foreign, or stale-scope marker is no answer at all
 *   ({@link evaluatePreplan}) and falls through.
 * - **A completed Planning run for this task** — {@link wasPrecededByPlanning}, the
 *   original probe, now the fallback rather than the sole signal. It is what still
 *   answers for a card whose label an operator removed after Planning ran, and for
 *   the split child whose label write failed and was healed by a marker-reuse
 *   Planning run.
 *
 * A split child is the case the run-history probe read backwards: it holds its
 * parent's plan and carries the label, but never has a `runs` row of its own — so
 * the correctly-labelled child looked unplanned while the one whose labelling
 * failed (and therefore got a Planning dispatch) looked planned. All three signals
 * are "a plan exists", so both paths now answer the same.
 *
 * Provider-agnostic throughout: the label and the description both come off the
 * neutral {@link WorkItem} the `PMProvider` resolved (ai/RULES.md §2), never a
 * GitHub shape.
 */
async function isPlannedForImplementation(
	projectId: string,
	taskId: string,
	workItem: WorkItem,
): Promise<boolean> {
	if (hasPlannedLabel(workItem)) return true;
	if (isPreplanSkip(evaluatePreplan(workItem))) return true;
	return await wasPrecededByPlanning(projectId, taskId);
}

/**
 * Resolve the *explicitly requested* reasoning level for a phase — the selected
 * target's level, which `resolveTargetPolicy` has already folded a per-run
 * `reasoningOverride` into. Unlike `model`, reasoning has no per-CLI defaults
 * tier: a default level valid for one model can be invalid for another (issue
 * #180). Omitting it here means the CLI keeps its own default behavior
 * (claude/codex get no reasoning flag; antigravity's combined-variant string
 * falls back to the model's default inside `resolveModelLaunch`), which is what
 * we persist as "Default (unknown)".
 *
 * A requested level is dropped (→ `undefined`) when the effective model doesn't
 * support it, so a stale override left over from a different model/CLI can't
 * launch an invalid variant — it degrades to the CLI/model default instead.
 */
function resolveReasoning(
	cli: AgentCli | undefined,
	model: string,
	requested?: ReasoningLevel,
): ReasoningLevel | undefined {
	if (!requested) return undefined;
	if (!cli) return requested;
	const cap = capabilityFor(cli, model);
	if (!cap) return requested; // legacy/unknown model — trust the value
	return (cap.reasoningChoices as readonly ReasoningLevel[]).includes(requested)
		? requested
		: undefined;
}

/**
 * Everything one dequeued job's model-target resolution depends on, resolved
 * once per job and threaded through run creation, the dispatch lease, and the
 * phase invocation — so all three agree on the *same* target instead of each
 * re-deriving one (issue #339's ordered-target addendum).
 */
export interface PhaseResolution {
	/** Global per-CLI default models — the tier between project and coded defaults. */
	globalDefaults: AgentDefaults | undefined;
	/**
	 * The target the federated eligibility gate selected together with its worker
	 * (issue #339) — the only availability-aware answer there is. Absent when the
	 * gate selected no worker, in which case the phase's preferred target applies
	 * (issue #703).
	 */
	selection?: DispatchSelection;
	/** Authenticated session that claimed `selection`; present exactly when selection is bound. */
	executionIdentity?: WorkerExecutionIdentity;
}

/**
 * The already-resolved inputs the pluggable phase executor runs from — the
 * trigger, its project and routing resolution, the wake-up job, and the claimed
 * `dispatch` (so the executor can build and push a `TaskAssignment` keyed by
 * `dispatch.id`). Issue #407 split `processJob` into a dispatcher half (claim →
 * trigger → gates → bind → run-row → settle, all shared) and this one pluggable
 * step; issue #553 left the control-plane executor (`src/router/dispatcher.ts`)
 * as its only implementation — it composes and pushes the assignment and awaits
 * the worker's `TaskExecutionResult`, adapting it back to a {@link
 * PhaseRunResult} (or throwing so the shared failure path settles it).
 */
export interface DispatchPhaseContext {
	trigger: TriggerResult;
	project: ProjectConfig;
	resolution: PhaseResolution;
	job: SwarmJob;
	runId: string | undefined;
	signal: AbortSignal;
	implementationUnplanned: boolean;
	dispatch: DispatchRow;
}

/**
 * Collaborators that let the control-plane transport path (issue #407) reuse
 * {@link processJob} verbatim while diverging only where it must. Built in one
 * place — `createControlPlaneDispatchDeps` (`src/router/dispatcher.ts`) — which
 * has been the sole caller since issue #553 deleted the in-process executor.
 */
export interface ProcessJobDeps {
	/**
	 * Options folded into the eligibility gate — the transport path passes a
	 * connectivity predicate so only socket-connected workers are selected
	 * (`src/worker/eligibility-gate.ts`).
	 */
	gateOptions?: DispatchGateOptions;
	/**
	 * Require a selected worker. There is no local executor, so an unfederated
	 * project (the gate returns no selection) has nowhere to run: it defers durably
	 * as a token-free `worker-eligibility` wait, naming the register/enroll commands
	 * that fix it.
	 */
	federatedOnly?: boolean;
	/**
	 * Resolve the execution identity a selected worker is bound with — the
	 * *selected* worker's live session, since the control plane binds the fenced
	 * claim on that worker's behalf rather than on a host credential of its own.
	 * Falls back to `processJob`'s `executionIdentity` argument when unset.
	 */
	resolveBindIdentity?: (
		selection: DispatchSelection,
	) => Promise<WorkerExecutionIdentity | undefined>;
	/**
	 * Run the resolved phase. Required: since issue #553 there is no in-process
	 * executor to default to — every phase runs on a worker the control plane
	 * pushed a `TaskAssignment` to.
	 */
	executePhase: (context: DispatchPhaseContext) => Promise<PhaseRunResult>;
	/**
	 * Hand one machine the self-update request a `worker-update` dispatch carries
	 * (issue #972). Required, like {@link executePhase} and for the same reason:
	 * the control plane is the side holding worker sockets, and a required member
	 * makes a missing wiring a compile error rather than an update that silently
	 * never arrives.
	 */
	pushWorkerUpdate: (workerId: string, requestId: string) => Promise<WorkerUpdatePushResult>;
	/**
	 * This job has just claimed its dispatch (issue #1076). A dispatch reaped on
	 * transport loss trusts its orphaned attempt to finish only while it waits for the
	 * automatic retry; once that retry is claimed the late result can no longer be
	 * adopted, so the control plane ends the trust here — before the gate or the task
	 * claim can defer the retry without ever pushing it. Fire-and-forget, and optional
	 * because only the side holding worker sockets has orphans to fence.
	 */
	onDispatchClaimed?: (dispatchId: string) => void;
}

/** Adapt the federated worker+target selection to the shared target-routing shape. */
function targetSelectionFor(selection: DispatchSelection | undefined): TargetSelection | undefined {
	if (!selection) return undefined;
	return {
		target: selection.target,
		index: selection.targetIndex,
		skipped: selection.skippedClis,
		fallback: false,
	};
}

/**
 * A phase run's result — the shape every `runXPhase` resolves to as far as the
 * worker cares. The orchestrators differ in their inputs and return richer
 * types, but all carry the agent run (`.agent`); the optional fields below are
 * the ones the worker (and the transport back-channel) read off the result.
 */
export interface PhaseRunResult {
	agent: AgentCliResult;
	/**
	 * The canonical completion status a PM-driven phase moved the item to, if any
	 * — `processJob` uses it to self-enqueue the next PM-driven phase
	 * (see {@link selfEnqueueNextPhase}).
	 */
	movedTo?: PmStatusKey;
	split?: { subTaskItemIds: string[]; mainTaskUpdated: boolean };
	/**
	 * The *other* board items this phase moved to {@link movedTo}: the split
	 * children a Planning run's `autoAdvance` took along with the source task
	 * (issue #911). Each needs its own {@link selfEnqueueNextPhase} for the same
	 * reason the source task does — the move is SWARM's own, so its webhook is
	 * dropped by loop prevention and nothing else would ever start it. Absent when
	 * the phase advanced nothing but its own item.
	 */
	advancedItemIds?: string[];
	/** Validated Planning scope, available only after a successful normal Planning run. */
	planningScope?: ProposedScope;
	/** The submitted verdict of a Review run — persisted onto its history row (issue #218). */
	verdict?: ReviewVerdict;
	/** This Review run's review-verdict safety-cap slot (1…`REVIEW_VERDICT_CAP`) — persisted onto its history row (issue #235). */
	reviewOrdinal?: number;
	/** This Review run's automation outcome (e.g. `manual-intervention-required`) — persisted onto its history row (issue #235). */
	automationOutcome?: ReviewAutomationOutcome;
	/**
	 * The PR this phase produced (Implementation only) — persisted onto its history
	 * row as the run's attribution PR (ADR-004 §4, issue #398). Absent for every
	 * phase that creates no PR.
	 */
	prUrl?: string;
	/**
	 * The outcome a Respond-to-CI run reported (issue #841) — only that phase
	 * reports one. A `no-fix` schedules the hand-back to Review
	 * (see {@link scheduleCiRecoveryIfNoFix}); `fixed` is untouched. Named apart
	 * from the phase result's own `outcome` because `RespondToReviewPhaseResult`
	 * already uses that name for a different union.
	 */
	ciOutcome?: RespondCiOutcome;
	/**
	 * What a Respond-to-CI `no-fix` run found (issue #1488): the cause it attributed
	 * the failure to, the failing tests and its explanation, keyed on the dispatched
	 * head. Persisted as `runs.ci_diagnosis`, which the shared-check-failure report
	 * reads back; nothing acts on it at settle. Absent for every other run.
	 */
	ciDiagnosis?: CiDiagnosis;
	/**
	 * A Review run's fold-in declaration (issue #953): the split siblings whose
	 * whole scope the reviewer traced through this pull request's diff. Persisted
	 * onto the run's history row, where a later merge reads it; nothing acts on it
	 * at settle. Absent for every other phase, and for the reviews — essentially
	 * all of them — that declared none.
	 */
	absorbed?: ReviewAbsorbed[];
	/**
	 * What a Resolve-conflicts catch-up pass produced (issue #1117) — merge
	 * automation's worker-side branch update, handed back to the merge dispatch
	 * waiting on it ({@link handBackWorkerBranchUpdate}). Absent for every other run.
	 */
	mergeCatchUp?: WorkerBranchUpdateOutcome;
	/**
	 * The report a Resolve problem run's agent handed back (issue #1395), which the
	 * control plane verifies against the bug report the run filed before settling it
	 * (`verifyResolveProblemOutcome`). Absent for every other run.
	 */
	resolveProblem?: ResolveProblemReport;
}

/**
 * The already-resolved inputs a single pipeline phase runs from — the normalized
 * shape the transport path (`../transport/assignment-execution.ts`) builds from a
 * pushed `TaskAssignment` before invoking a phase. Centralizing the per-phase
 * runner switch in {@link runAssignedPhase} is what keeps every phase's argument
 * mapping in exactly one place.
 */
export interface AssignedPhaseInputs {
	phase: TriggerPhase;
	taskId: string;
	project: ProjectConfig;
	/**
	 * The repository this run acts on — the same value its run row records
	 * (`runs.repository`, issue #683). Resolved control-plane side, where the run
	 * row is written, and carried on the assignment because a DB-free worker
	 * cannot read that row (ADR-003 §2) — exactly like {@link boardItemId}. Review
	 * keys its verdict ledger on it (issue #692); identical to `project.repo`
	 * because both are resolved from the job's own repository — `processJob` scopes
	 * the project to it (issue #699) and the dispatcher fills this from the same
	 * source — not because a project holds only one (issue #685).
	 */
	repository: string;
	cli?: AgentCli;
	model?: string;
	reasoning?: ReasoningLevel;
	customPrompt?: string;
	timeoutMs?: number;
	/**
	 * How this attempt treats the work a prior one preserved — session to assign or
	 * resume, delivery/branch progress to adopt, and the recovery mode the
	 * worktree gate enforces. **Required, and one value rather than five optional
	 * siblings** (issue #591): the members are declared once
	 * (`RecoveryIntentSchema`, `../queue/jobs.ts`) and resolved once
	 * (`phaseRecoveryFromAssignment`, same file), so a member added there fails to
	 * compile at every construction site instead of quietly defaulting to "this
	 * attempt has no recovery intent" — the shape that let `recoveryMode` reach no
	 * executor at all while every write path kept setting it.
	 */
	recovery: PhaseRecovery;
	/** The database run id, when one exists for this attempt. */
	runId?: string;
	/** External cancellation — aborting kills the agent CLI. */
	signal?: AbortSignal;
	/** Agent runner (output-forwarding-wrapped by the caller); defaults are the phase's own. */
	runAgent: typeof runAgentCli;
	/** Worktree runtime selected by the executor; unset keeps the store-backed host path. */
	worktrees?: GitWorktreeManager;
	/** planning / implementation: the board item to act on. */
	workItem?: WorkItem;
	/**
	 * planning / implementation / respond-to-review only: the resolved
	 * control-plane PM write delegate (ADR-004 §2, {@link resolvePmDelivery}) or
	 * DB-free dispatch injection (ADR-003 §2, `../transport/assignment-execution.ts`),
	 * or `undefined` to use the phase's own in-process provider (the local host
	 * worker, via `requireProjectPMProvider`). Mirrors {@link delivery} on the
	 * SCM side.
	 */
	pm?: PMProvider;
	/** implementation: called once the task branch has been acquired, for resume idempotency. */
	onBranchProvisioned?: () => Promise<void>;
	/**
	 * implementation: the task branch an earlier run already decided (issue #1241),
	 * resolved control-plane side from the run record — reused, never re-rendered.
	 */
	taskBranch?: string;
	/** implementation: called with the task branch's name once the phase decides it (issue #1241). */
	onBranchNamed?: (branch: string) => Promise<void>;
	/**
	 * implementation / respond-to-review / respond-to-ci: the commit subject
	 * Implementation decided for the task (issue #1242), resolved control-plane side
	 * from the run record — reused by Implementation, committed with by a fix.
	 */
	commitSubject?: string;
	/** implementation: called with the commit subject once the phase decides it (issue #1242). */
	onCommitSubjectNamed?: (commitSubject: string) => Promise<void>;
	/**
	 * implementation: the pull request an earlier Implementation run of the task
	 * delivered (issue #1334), resolved control-plane side from the run record — a
	 * delivered pull request no longer open makes this attempt start afresh.
	 */
	deliveredPullRequestUrl?: string;
	/**
	 * planning / implementation: the blockers this dispatch's previous attempt deferred
	 * on, from the job payload's `dependencyBlockers` — a re-check that cannot read the
	 * item's blockers stays held on these (issue #1508).
	 */
	heldOnDependencies?: readonly HeldDependencyBlocker[];
	/** PR-driven phases (review / respond-to-* / resolve-conflicts). */
	prNumber?: string;
	prBranch?: string;
	headSha?: string;
	/** respond-to-review only. */
	reviewId?: string;
	/**
	 * respond-to-review only: the board card this PR's task was dispatched from,
	 * resolved control-plane side from the durable `runs.work_item_id` link
	 * (`../dispatch/board-card.ts`, issue #498) so the DB-free worker needs no
	 * database to report board status (ADR-003 §2). Undefined when nothing links
	 * the task to a card, in which case the phase falls back to its legacy
	 * URL-suffix lookup.
	 */
	boardItemId?: string;
	/** resolve-conflicts only. */
	baseBranch?: string;
	baseSha?: string;
	/**
	 * resolve-conflicts only: run merge automation's worker-side branch update
	 * (issue #1117, `runResolveConflictsCatchUp`) instead of a conflict resolution.
	 */
	catchUpOnly?: boolean;
	/**
	 * resolve-problem only (issue #1395): the prompt the control plane composed — it
	 * holds the failed run's record, so the worker runs this text verbatim — and the
	 * operator MCP endpoint with the run-bound token minted for this run.
	 */
	systemPrompt?: string;
	swarmMcp?: SwarmMcpAccess;
	/**
	 * review / respond-to-review only: the resolved control-plane SCM delivery
	 * provider (ADR-004 §2, {@link resolveScmDelivery}) or DB-free dispatch
	 * injection (ADR-003 §2, `../transport/assignment-execution.ts`), or
	 * `undefined` to use the phase's own in-process delegate (the local host
	 * worker, via the project's registered SCM provider).
	 *
	 * A transport worker, which holds no `DATABASE_URL`, additionally injects an
	 * operator-token `agentToken` alongside `delivery` (and, for board-driven
	 * phases, a `pm`; for review, a `reviewLedger`) so no phase reaches into the
	 * secret store or the DB. The two are independent seams: each phase resolves
	 * its own default for whichever is unset, so a caller that leaves both unset
	 * gets the project's registered delivery provider plus the agent token from
	 * `getPersonaToken`.
	 */
	delivery?: ScmDeliveryProvider;
	agentToken?: string;
	/**
	 * review only: the review-verdict ledger the phase reads the re-review signal
	 * and writes its submitted slot through (`../pipeline/review-ledger.ts`).
	 * Injected by a DB-free worker with the transport-backed implementation
	 * (ADR-003 §2, `../transport/review-ledger-delivery.ts`), since that worker
	 * cannot reach `review_verdicts` itself. Left unset by the in-process path,
	 * which keeps the phase's own repository defaults.
	 */
	reviewLedger?: ReviewVerdictLedger;
	/**
	 * respond-to-review only: how the phase schedules the one follow-up Review a
	 * pushed fix owes (issue #241). Injected by a DB-free worker with the
	 * transport-backed implementation (ADR-003 §2,
	 * `../transport/follow-up-review-delivery.ts`), since the default writes a
	 * dispatch row and enqueues a job — a `DATABASE_URL`/`REDIS_URL` that worker
	 * does not have. Left unset by the in-process path, which keeps the phase's own
	 * `scheduleFollowUpReviewDefault`.
	 */
	scheduleFollowUpReview?: ScheduleFollowUpReview;
}

/**
 * Dispatch already-resolved {@link AssignedPhaseInputs} to the matching
 * `runXPhase` orchestrator — the single per-phase switch both the in-process and
 * transport dispatch paths share. The phase owns its own worktree lifecycle, so
 * this provisions nothing; it only forwards each phase its inputs, defaulting a
 * board-driven phase's PM provider to the concrete in-process one when no
 * control-plane write delegate was injected (`inputs.pm` — {@link
 * resolvePmDelivery}). That fallback is the one place a concrete provider is
 * named, per ai/RULES.md §2.
 *
 * A missing phase-required input (a planning/implementation call with no
 * `workItem`, a PR phase with no coordinates) throws here rather than reaching
 * the orchestrator with an undefined argument — the trigger union and the
 * `TaskAssignment` schema both guarantee these upstream, so a violation is a
 * programming error at this seam.
 */
export async function runAssignedPhase(inputs: AssignedPhaseInputs): Promise<PhaseRunResult> {
	const { project, taskId, runId, signal, runAgent, cli, model, reasoning, customPrompt } = inputs;
	const timeoutMs = inputs.timeoutMs;
	// Session threading and recovery, uniform across every phase (issue: cross-CLI
	// resume). On a resume retry the persisted id is handed back as the CLI's
	// resume id; on a fresh run it's assigned as claude's `--session-id`
	// (codex/agy ignore the assign and have their id captured post-run).
	// `recoveryMode` rides the same object into every phase, which is what makes
	// the recovery gate (`executeRecoveryGate`, `../pipeline/resume.ts`) reachable
	// on the host that actually holds the preserved checkout (issue #591).
	//
	// **Destructured, never re-listed.** This is the last hop before a phase, so a
	// member named here by hand is a member the next author can forget — the same
	// shape that let `recoveryMode` reach no executor at all. Splitting off the one
	// member that is *not* uniform (`resumeExistingBranch`, which only Implementation
	// takes) leaves the rest to spread through as a rest object, so a member added
	// to `PhaseRecovery` arrives at every phase with no edit here.
	const { resumeExistingBranch, ...session } = inputs.recovery;
	// Additive DB-free injection (see `AssignedPhaseInputs`): forward an injected
	// PM/delivery/token straight through, defaulting the PM to the project's
	// registry-resolved provider (never a concrete one, per ai/RULES.md §2) and
	// leaving delivery/`getToken` unset so a phase builds its own DB-backed default
	// on the in-process path. `agentToken` becomes the phase's `getToken` seam.
	const { delivery } = inputs;
	const agentToken = inputs.agentToken;
	const getToken = agentToken !== undefined ? async () => agentToken : undefined;
	// Resolved lazily so a phase that takes no PM provider (review / respond-to-ci /
	// resolve-conflicts) constructs none — preserving the in-process path exactly.
	const resolvePm = () => inputs.pm ?? requireProjectPMProvider(project);
	switch (inputs.phase) {
		case 'planning':
			if (!inputs.workItem) throw new Error('planning phase requires a workItem');
			return runPlanningPhase({
				project,
				worktrees: inputs.worktrees,
				workItem: inputs.workItem,
				taskId,
				pm: resolvePm(),
				cli,
				model,
				reasoning,
				customPrompt,
				autoAdvance: project.pipeline?.planning?.autoAdvance,
				autoSplit: project.pipeline?.planning?.autoSplit,
				maxConcerns: project.pipeline?.planning?.maxConcerns,
				verifyPlan: project.pipeline?.planning?.verifyPlan,
				heldOnDependencies: inputs.heldOnDependencies,
				timeoutMs,
				signal,
				// The run-row id anchors the plan comment's per-delivery idempotency
				// marker (planning.ts `planDeliveryMarker`): stable across a retry of
				// this run, fresh for a later replan, so a retry reuses its comment
				// while a replan posts anew.
				runId,
				...session,
				runAgent,
			});
		case 'implementation':
			if (!inputs.workItem) throw new Error('implementation phase requires a workItem');
			return runImplementationPhase({
				project,
				worktrees: inputs.worktrees,
				workItem: inputs.workItem,
				taskId,
				pm: resolvePm(),
				delivery,
				getToken,
				cli,
				model,
				reasoning,
				customPrompt,
				resumeExistingBranch,
				onBranchProvisioned: inputs.onBranchProvisioned,
				taskBranch: inputs.taskBranch,
				onBranchNamed: inputs.onBranchNamed,
				commitSubject: inputs.commitSubject,
				onCommitSubjectNamed: inputs.onCommitSubjectNamed,
				deliveredPullRequestUrl: inputs.deliveredPullRequestUrl,
				heldOnDependencies: inputs.heldOnDependencies,
				// Identifies this attempt to the provision-time collision gate, so a
				// lease left behind by a crashed run is recognised as an orphan instead
				// of wedging this one as `live-leased` (issue #427). Every phase below
				// passes it for the same reason.
				runId,
				...session,
				timeoutMs,
				signal,
				runAgent,
			});
		case 'review':
			if (inputs.prNumber === undefined || inputs.headSha === undefined) {
				throw new Error('review phase requires prNumber and headSha');
			}
			return runReviewPhase({
				project,
				// The run's own repository rather than `project.repo` — what its verdict
				// ledger rows key on (issue #692).
				repository: inputs.repository,
				worktrees: inputs.worktrees,
				prNumber: inputs.prNumber,
				headSha: inputs.headSha,
				taskId,
				delivery,
				getToken,
				// Undefined on the in-process/same-host paths, where the phase keeps its
				// own `review_verdicts` repository defaults; set only by the DB-free
				// worker, whose ledger calls travel to the control plane.
				getPriorSubmittedReview: inputs.reviewLedger?.getPriorSubmittedReview,
				markReviewVerdictSubmitted: inputs.reviewLedger?.markReviewVerdictSubmitted,
				abandonReviewVerdict: inputs.reviewLedger?.abandonReviewVerdict,
				cli,
				model,
				reasoning,
				customPrompt,
				runId,
				...session,
				timeoutMs,
				signal,
				runAgent,
			});
		case 'respond-to-review':
			if (
				inputs.prNumber === undefined ||
				inputs.prBranch === undefined ||
				inputs.reviewId === undefined ||
				inputs.headSha === undefined
			) {
				throw new Error(
					'respond-to-review phase requires prNumber, prBranch, reviewId and headSha',
				);
			}
			return runRespondToReviewPhase({
				project,
				worktrees: inputs.worktrees,
				prNumber: inputs.prNumber,
				prBranch: inputs.prBranch,
				reviewId: inputs.reviewId,
				headSha: inputs.headSha,
				taskId,
				pm: resolvePm(),
				boardItemId: inputs.boardItemId,
				commitSubject: inputs.commitSubject,
				delivery,
				getToken,
				// Undefined on the in-process/same-host paths, where the phase keeps its
				// own dispatch+queue scheduler; set only by the DB-free worker, whose
				// follow-up enqueue travels to the control plane.
				scheduleFollowUpReview: inputs.scheduleFollowUpReview,
				cli,
				model,
				reasoning,
				customPrompt,
				runId,
				...session,
				timeoutMs,
				signal,
				runAgent,
			});
		case 'respond-to-ci':
			if (
				inputs.prNumber === undefined ||
				inputs.prBranch === undefined ||
				inputs.headSha === undefined
			) {
				throw new Error('respond-to-ci phase requires prNumber, prBranch and headSha');
			}
			return runRespondToCiPhase({
				project,
				worktrees: inputs.worktrees,
				prNumber: inputs.prNumber,
				prBranch: inputs.prBranch,
				headSha: inputs.headSha,
				taskId,
				commitSubject: inputs.commitSubject,
				delivery,
				getToken,
				cli,
				model,
				reasoning,
				customPrompt,
				runId,
				...session,
				timeoutMs,
				signal,
				runAgent,
			});
		case 'resolve-conflicts':
			if (
				inputs.prNumber === undefined ||
				inputs.prBranch === undefined ||
				inputs.headSha === undefined ||
				inputs.baseBranch === undefined ||
				inputs.baseSha === undefined
			) {
				throw new Error(
					'resolve-conflicts phase requires prNumber, prBranch, headSha, baseBranch and baseSha',
				);
			}
			if (inputs.catchUpOnly) {
				// No agent, no prompt, no session: git alone merges the base, and what it
				// produced travels back as the run's result.
				const { agent, catchUp } = await runResolveConflictsCatchUp({
					project,
					worktrees: inputs.worktrees,
					prNumber: inputs.prNumber,
					prBranch: inputs.prBranch,
					headSha: inputs.headSha,
					baseBranch: inputs.baseBranch,
					baseSha: inputs.baseSha,
					taskId,
					delivery,
					cli,
					runId,
					recoveryMode: session.recoveryMode,
					signal,
				});
				return { agent, mergeCatchUp: catchUp };
			}
			return runResolveConflictsPhase({
				project,
				worktrees: inputs.worktrees,
				prNumber: inputs.prNumber,
				prBranch: inputs.prBranch,
				headSha: inputs.headSha,
				baseBranch: inputs.baseBranch,
				baseSha: inputs.baseSha,
				taskId,
				delivery,
				cli,
				model,
				reasoning,
				customPrompt,
				runId,
				...session,
				timeoutMs,
				signal,
				runAgent,
			});
		case 'resolve-problem': {
			if (inputs.systemPrompt === undefined || inputs.swarmMcp === undefined) {
				throw new Error('resolve-problem phase requires systemPrompt and swarmMcp');
			}
			// No worktree and no session resume: the agent runs in a fresh scratch
			// directory, which is what a CLI's session store keys on. The project's custom
			// prompt is already part of the composed prompt.
			const { agent, report } = await runResolveProblem({
				taskId,
				prompt: inputs.systemPrompt,
				swarmMcp: inputs.swarmMcp,
				cli,
				model,
				reasoning,
				sessionId: session.sessionId,
				runId,
				timeoutMs,
				signal,
				runAgent,
			});
			return { agent, resolveProblem: report };
		}
	}
}

/**
 * The per-phase agent override (`cli`/`model`) a project configured, resolved
 * once so a run row can record the *requested* model at creation and so the
 * dispatch lease can be renewed to cover the phase's own wall-clock timeout.
 * `model` may be undefined — "the phase's coded default is in effect", the same
 * convention `describeAgent` uses.
 *
 * `engine` is the resolved effective CLI (`cli` with the coded {@link
 * DEFAULT_ENGINE} applied), persisted on the run row at creation/reset so the
 * dashboard shows it while a run is still `running` (issue #169); `cli` stays
 * undefined-preserving because the phase orchestrators expect that (they apply
 * their own `DEFAULT_*_CLI`). Finalization still records what actually ran
 * (`AgentCliResult.cli`), confirming or correcting the persisted engine.
 *
 * The model is resolved through the phase's own fallback chain (per-phase →
 * project default → global default → coded default), so the recorded value
 * matches what actually runs.
 *
 * Which of the phase's `targets` is resolved comes from {@link PhaseResolution}:
 * the federated gate's chosen target when a worker was selected for it (issue
 * #339), else the phase's preferred target, since with no worker there is no
 * executing host to route against (issue #703, see {@link selectTarget}). A
 * per-run override still pins one exact target and is never routed around.
 */
function agentOverrideFor(
	project: ProjectConfig,
	resolution: PhaseResolution,
	phase: TriggerPhase,
	job?: SwarmJob,
	implementationUnplanned = false,
): {
	cli?: AgentCli;
	engine: AgentCli;
	model?: string;
	reasoning?: ReasoningLevel;
	timeoutMs?: number;
	customPrompt?: string;
	/** The routing decision behind `cli`, when the phase configured targets. */
	routing?: TargetSelection;
} {
	const phaseConfig = phaseAgentConfig(project, phase, implementationUnplanned);
	// A per-run override pins one exact selection (a manual "retry with this
	// CLI/model" — `src/api/routers/runs.ts`), so it wins over routing: the run
	// resolves against the phase's own configured selection, as it did before.
	const policy = resolveTargetPolicy(phaseConfig, job);
	// The gate's selection is the only availability-aware answer: it picked the
	// target together with the host that will run it. Without one, no executing
	// host is known, so the walk is handed no availability set and declines —
	// keeping the phase's preferred target (issue #703).
	const routing = policy.pinned
		? undefined
		: (targetSelectionFor(resolution.selection) ?? selectTarget(phaseConfig.targets, undefined));
	// With no routing decision the policy's own first entry applies: the pinned
	// target, or the phase's coded defaults when it configured no list at all.
	const target = routing?.target ?? policy.targets[0];
	const cli = target.cli;
	const model = resolveModel(project, resolution.globalDefaults, cli, target.model);
	const reasoning = resolveReasoning(cli, model, target.reasoning);
	// Fall back to the worker's default wall-clock timeout when the project set no
	// per-phase override, so *every* agent invocation is bounded (issue #165).
	return {
		cli,
		engine: cli ?? DEFAULT_ENGINE,
		model,
		reasoning,
		routing,
		timeoutMs: phaseConfig.timeoutMs ?? AGENT_TIMEOUT_MS,
		// The project's optional per-phase custom prompt (issue #135). No default —
		// absent means the phase composes exactly its static prompt.
		customPrompt: phaseConfig.prompt,
	};
}

/**
 * Best-effort load of the global per-CLI default models (`agents.defaults` in
 * the DB-backed app settings, `src/config/app-settings.ts`) — the tier
 * `resolveModel` walks between a project's own defaults and the coded defaults.
 * A DB hiccup here must never fail a real pipeline run, so this swallows+logs
 * any error and returns `undefined` (fall through to the coded defaults),
 * consistent with the "run tracking is best-effort" contract in this file.
 */
async function loadGlobalDefaults(): Promise<AgentDefaults | undefined> {
	try {
		return (await getAppSettings()).agents?.defaults;
	} catch (err) {
		logger.error('Failed to load global agent defaults (using coded defaults)', {
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * The `agent_session_id` column a run reset writes. A resume leaves the stored
 * id untouched (`undefined`) — it is the very id being resumed. An attempt that
 * *assigns* instead records the id it is about to hand the CLI, mirroring
 * `createRun`'s `agentSessionId: id` for a first attempt, so a retry that dies
 * before it can finalize still leaves a recoverable session behind rather than a
 * null column.
 */
function resetSessionColumn(job: SwarmJob): string | null | undefined {
	return job.resumeSession ? undefined : (job.agentSessionId ?? null);
}

/**
 * The recovery record a retry's re-bind writes: `recovered` for an attempt that
 * carries a recovery mode, or that reuses a provisioned Implementation branch (issue
 * #1197), and `null` otherwise. The non-null write is what keeps the sticky
 * `preservedWorkerId` across the bind (`recoveryWriteSql`); a branch retry needs it
 * even with no mode, because a pre-run wait binds the row with no worker, and a pin
 * dropped there would let the next wake-up route the retry to a machine that does not
 * have the branch.
 */
function rebindRecovery(
	job: SwarmJob,
): { state: 'recovered'; agentSessionId: string | null } | null {
	return job.recoveryMode || job.implementationBranchProvisioned === true
		? { state: 'recovered', agentSessionId: job.agentSessionId ?? null }
		: null;
}

async function tryReuseLatestRun(
	project: ProjectConfig,
	resolution: PhaseResolution,
	trigger: TriggerResult,
	job: SwarmJob,
	dispatchId: string,
	implementationUnplanned = false,
): Promise<string | undefined> {
	// `project` is already scoped to this job's repository (`processJob`), and a reset
	// keeps the row's repository and identity, so the lookup must not leave it (issue #1108).
	const prior = await getLatestRunForTask(project.id, project.repo, trigger.taskId, trigger.phase);
	if (!prior || (!isRetryPendingStatus(prior.status) && prior.status !== 'failed'))
		return undefined;
	// Terminating a run cancels *that* run only (issue #1361). A row a user
	// terminated — recorded as such, or still carrying its cancellation marker (a
	// deferred run terminated from the dashboard keeps it, see `runs.terminate`) —
	// is never taken over by a new request: reusing its id would inherit the
	// cancellation, and the #912 start check would refuse the operator's fresh
	// board move. This attempt is recorded on a fresh row instead. A job that
	// *carries* the run id (its own queued retry) goes through `tryResetCarriedRun`
	// and is still refused, as #912 requires.
	if (
		prior.failureDiagnosis?.kind === 'user-terminated' ||
		(await isRunCancellationRequested(prior.id))
	) {
		logger.info('Latest run row was terminated by a user — recording this request on a fresh row', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			runId: prior.id,
			dispatchId,
		});
		return undefined;
	}
	// Take the row over before writing anything to it (issue #1102). A retry-pending
	// row can still be owned by another active dispatch — an earlier review's
	// `retry-scheduled` Respond-to-review, say — and resetting it first would write
	// this attempt's status, worker and payload over a run that is not ours, then
	// fail on `uq_dispatches_active_run` at `markDispatchRunning`. The bind lets the
	// index refuse up front, and this attempt is recorded on a fresh row instead. No
	// unbind is needed if the reset below then matches nothing: `markDispatchRunning`
	// / `deferDispatchToPending` rebind the dispatch to the row actually used.
	if (!(await bindDispatchToRun(dispatchId, prior.id))) {
		logger.info(
			'Latest run row is still owned by another active dispatch — recording this attempt on a fresh row',
			{
				projectId: project.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				runId: prior.id,
				dispatchId,
			},
		);
		return undefined;
	}
	if (job.resumeSession && prior.agentSessionId) {
		job.agentSessionId = prior.agentSessionId;
	} else if (!job.resumeSession) {
		// Deliberately stricter than the carried-run path below: a job that names no
		// run row can be an older payload whose id was never re-derived, and this
		// path has no row-level check to tell a spent id from a fresh one. Dropping
		// it lets the CLI mint its own rather than risk re-assigning a used one.
		delete job.agentSessionId;
	}
	const overrides = agentOverrideFor(
		project,
		resolution,
		trigger.phase,
		job,
		implementationUnplanned,
	);
	const recoveryVal = rebindRecovery(job);
	const claimed = await resetRunToRunning(
		prior.id,
		{ ...job, runId: prior.id },
		prior.status,
		overrides.model,
		overrides.timeoutMs,
		overrides.reasoning ?? null,
		overrides.engine,
		resetSessionColumn(job),
		recoveryVal,
		resolution.selection?.workerId,
		resolution.executionIdentity?.fencingToken,
		resolution.selection?.ownerUserId,
	);
	if (!claimed) return undefined;
	job.runId = prior.id;
	return prior.id;
}

async function tryResetCarriedRun(
	project: ProjectConfig,
	resolution: PhaseResolution,
	trigger: TriggerResult,
	job: SwarmJob,
	implementationUnplanned = false,
): Promise<string | undefined> {
	const runId = job.runId;
	if (!runId) return undefined;
	try {
		const overrides = agentOverrideFor(
			project,
			resolution,
			trigger.phase,
			job,
			implementationUnplanned,
		);
		const recoveryVal = rebindRecovery(job);
		return (await resetRunToRunning(
			runId,
			job,
			undefined,
			overrides.model,
			overrides.timeoutMs,
			overrides.reasoning ?? null,
			overrides.engine,
			resetSessionColumn(job),
			recoveryVal,
			resolution.selection?.workerId,
			resolution.executionIdentity?.fencingToken,
			resolution.selection?.ownerUserId,
		))
			? runId
			: undefined;
	} catch (err) {
		logger.error('Failed to reset run row for retry (creating a new one)', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			runId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * Best-effort creation of a run-history row before a phase runs. Run tracking is
 * a secondary, single-dev dashboard view (issue #102); a DB hiccup here must
 * never fail an actual pipeline run, so this swallows and logs any error and
 * returns `undefined` — the completion path then no-ops for a run with no id.
 *
 * When the job carries an `existingRunId` (a re-enqueued deferred run, or a
 * manual "Retry now" — issue #136), the originating row is *reset* to `running`
 * and reused rather than inserting a second one, so a retry shows as one run on
 * the dashboard, not two. If that row no longer exists (pruned between the
 * deferral and the retry), this falls through to creating a fresh row.
 */
/**
 * Best-effort PR title for a PR-driven run's history row (review / respond-to-*),
 * so the dashboard shows the human-readable title instead of the synthetic
 * `<pr>-respond` taskId. Swallows+logs any error and returns `undefined` — a
 * failed title lookup (transient API blip, missing token) must never fail the
 * run, consistent with the "run tracking is best-effort" contract in this file.
 */
async function tryFetchPrTitle(
	project: ProjectConfig,
	prNumber: string,
): Promise<string | undefined> {
	try {
		const title = await requireProjectSCMProvider(project).getPullRequestTitle(
			project,
			Number(prNumber),
		);
		return title ?? undefined;
	} catch (err) {
		logger.debug('Failed to fetch PR title for run row (continuing without it)', {
			projectId: project.id,
			prNumber,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * Reuse an existing `runs` row for this job rather than inserting a new one:
 * the carried row when the job names one (a re-enqueued deferral or manual
 * retry — issue #136), otherwise the latest terminal row for the task in this
 * repository (issue #1108) that no other active dispatch owns (issue #1102) and
 * no user terminated (issue #1361).
 * Returns the reused row's id, or `undefined` when there's nothing to reuse (the caller
 * then creates a fresh row). Restores a resumable Claude session id from the
 * carried row onto the job before resetting it, so a resumed retry threads the
 * session through to the phase.
 */
async function reuseRunRow(
	project: ProjectConfig,
	resolution: PhaseResolution,
	trigger: TriggerResult,
	job: SwarmJob,
	dispatchId: string,
	implementationUnplanned = false,
): Promise<string | undefined> {
	const existingRunId = job.runId;
	if (existingRunId) {
		try {
			const existing = await getRunByIdFromDb(existingRunId);
			// Only when this attempt is actually resuming that session. An attempt
			// that isn't *assigns* its `agentSessionId` (`claude --session-id`), and
			// the payload already carries a freshly minted, unused id for that
			// (`deriveRetryJobPayload` / `reconstructRetryJob`); overwriting it with
			// the row's spent id makes the attempt exit 1 on `Session ID <id> is
			// already in use` before doing any work. The row can still hold one — a
			// terminated run preserves its session, and a swallowed finalize error
			// leaves the previous attempt's id in place — so the flag, not the
			// column, decides.
			if (job.resumeSession && existing?.agentSessionId) {
				job.agentSessionId = existing.agentSessionId;
			}
		} catch (err) {
			logger.debug('Failed to load resumable agent session (retrying from scratch)', {
				runId: existingRunId,
				error: describeError(err),
			});
		}
		return tryResetCarriedRun(project, resolution, trigger, job, implementationUnplanned);
	}
	// Every Resolve problem attempt is its own row, linked to the run it is for (issue
	// #1395): the latest one for the task may belong to another failed run entirely.
	if (trigger.phase === 'resolve-problem') return undefined;
	try {
		return await tryReuseLatestRun(
			project,
			resolution,
			trigger,
			job,
			dispatchId,
			implementationUnplanned,
		);
	} catch (err) {
		logger.error('Failed to reuse terminal run row (creating a new one)', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * The task branch stored for this task by an earlier Implementation run (issue
 * #1241), best-effort: a failed read decides the branch afresh, as a task with no
 * stored branch does, rather than failing the dispatch.
 */
async function tryFindStoredTaskBranch(
	project: ProjectConfig,
	taskId: string,
): Promise<string | undefined> {
	return tryFindStored('task branch', findStoredTaskBranch, project, taskId);
}

/**
 * The commit subject stored for this task by an earlier Implementation run (issue
 * #1242), best-effort in the same way as {@link tryFindStoredTaskBranch}.
 */
async function tryFindStoredCommitSubject(
	project: ProjectConfig,
	taskId: string,
): Promise<string | undefined> {
	return tryFindStored('commit subject', findStoredCommitSubject, project, taskId);
}

/**
 * The pull request an earlier Implementation run of this task delivered (issue
 * #1334), best-effort in the same way: a failed read leaves the attempt to resume
 * the task branch exactly as it did before.
 */
async function tryFindStoredPullRequestUrl(
	project: ProjectConfig,
	taskId: string,
): Promise<string | undefined> {
	return tryFindStored('delivered pull request', findStoredPullRequestUrl, project, taskId);
}

async function tryFindStored(
	what: string,
	find: (projectId: string, repository: string, taskId: string) => Promise<string | undefined>,
	project: ProjectConfig,
	taskId: string,
): Promise<string | undefined> {
	try {
		return await find(project.id, project.repo, taskId);
	} catch (err) {
		logger.warn(`Could not read the stored ${what} (deciding it afresh)`, {
			projectId: project.id,
			taskId,
			error: describeError(err),
		});
		return undefined;
	}
}

async function tryCreateRun(
	project: ProjectConfig,
	resolution: PhaseResolution,
	trigger: TriggerResult,
	job: SwarmJob,
	dispatchId: string,
	implementationUnplanned = false,
): Promise<string | undefined> {
	const reusedRunId = await reuseRunRow(
		project,
		resolution,
		trigger,
		job,
		dispatchId,
		implementationUnplanned,
	);
	if (reusedRunId) return reusedRunId;
	// A Resolve problem run records no pull request of its own (issue #1395): it acts
	// on none, and every read keyed on `runs.pr_number` means "a run of that PR's
	// pipeline". Its failed run, linked by `resolves_run_id`, names the PR.
	const prNumber =
		trigger.phase !== 'resolve-problem' && 'prNumber' in trigger ? trigger.prNumber : undefined;
	try {
		const overrides = agentOverrideFor(
			project,
			resolution,
			trigger.phase,
			job,
			implementationUnplanned,
		);
		const runId = await createRun({
			projectId: project.id,
			// The repository this run acts on (issue #683). `project` is already scoped to
			// the job's own repository by `processJob` (issue #684 phase 2), so this reads
			// the event's repository for an SCM job and the default entry for a board one —
			// the row is the durable record of what the run actually ran against, which is
			// what every control-plane path that starts from a run rescopes from.
			repository: project.repo,
			taskId: trigger.taskId,
			phase: trigger.phase,
			workerId: resolution.selection?.workerId,
			// The owner of that worker, already resolved by the dispatch gate — the
			// user half of the attribution record (ADR-004 §4, issue #398).
			workerUserId: resolution.selection?.ownerUserId,
			workerFencingToken: resolution.executionIdentity?.fencingToken,
			workItemId:
				'workItem' in trigger
					? trigger.workItem.id
					: trigger.phase === 'resolve-problem'
						? trigger.workItemId
						: undefined,
			workItemTitle: 'workItem' in trigger ? trigger.workItem.title : undefined,
			workItemUrl: 'workItem' in trigger && trigger.workItem.url ? trigger.workItem.url : undefined,
			prNumber,
			prTitle: prNumber ? await tryFetchPrTitle(project, prNumber) : undefined,
			engine: overrides.engine,
			model: overrides.model,
			reasoning: overrides.reasoning,
			timeoutMs: overrides.timeoutMs,
			jobPayload: job,
			// The failed run this attempt is for (issue #1395), or a ticket attempt's
			// anchor run (issue #1425) — what links the two on the run list and in
			// either run's detail. None for a stuck ticket that never ran.
			resolvesRunId: trigger.phase === 'resolve-problem' ? trigger.failedRunId : undefined,
		});
		job.agentSessionId = runId;
		return runId;
	} catch (err) {
		logger.error('Failed to create run row (continuing)', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * Best-effort opening of the run's attempt record (issue #1400). Like the rest of run
 * tracking a DB hiccup here must never fail the phase; the attempt's output is then
 * kept unattributed.
 */
async function tryOpenRunAttempt(runId: string, dispatchId: string): Promise<void> {
	try {
		await openRunAttempt(runId, dispatchId);
	} catch (err) {
		logger.error('Failed to record the run attempt (continuing)', {
			runId,
			dispatchId,
			error: describeError(err),
		});
	}
}

/**
 * Best-effort reopening of the lost attempt an adopted late result settles (issues
 * #1076, #1400), so the run's real outcome is recorded on it instead of the deferral
 * its reap closed it with. Like {@link tryOpenRunAttempt}, a DB hiccup here must never
 * fail the phase.
 */
async function tryReopenAdoptedRunAttempt(
	runId: string,
	dispatchId: string,
	workerId: string,
): Promise<void> {
	try {
		const reopened = await reopenAdoptedRunAttempt(runId, dispatchId, workerId);
		if (!reopened) {
			logger.warn('No recorded attempt matches the adopted late result (history unchanged)', {
				runId,
				dispatchId,
				workerId,
			});
		}
	} catch (err) {
		logger.error('Failed to reopen the adopted run attempt (continuing)', {
			runId,
			dispatchId,
			workerId,
			error: describeError(err),
		});
	}
}

/**
 * Best-effort finalization of a run-history row: set its terminal columns and,
 * when the run produced captured output, store its stdout/stderr. No-ops when
 * `runId` is undefined (creation failed) and swallows+logs any DB error, so the
 * two completion sites (success/failure) don't each repeat the try/catch and a
 * DB hiccup can't turn a settled pipeline run into a failed job (issue #102).
 */
async function finalizeRun(
	runId: string | undefined,
	input: CompleteRunInput,
	agent?: ReportedAgentResult,
): Promise<void> {
	if (!runId) return;
	try {
		await completeRun(runId, input);
		// Only when there is output to store: a control-plane stand-in carries empty
		// stdout/stderr (the router ran no agent), and since issue #596 a *terminal*
		// federated failure carries one too — writing it would blank the logs a live
		// stream had already persisted for the run.
		if (agent && (agent.stdout || agent.stderr))
			await storeRunLogs(runId, agent.stdout, agent.stderr);
	} catch (err) {
		logger.error('Failed to finalize run row (continuing)', {
			runId,
			error: describeError(err),
		});
	}
}

/**
 * Finalize a run row for a failed/deferred outcome. A `phase-deferred` outcome
 * records `deferred` (the run will retry — not an error); anything else records
 * `failed`. When the failure carried its agent result ({@link AgentRunError.agent}),
 * its engine/exit/timing columns and captured logs are persisted too; a failure
 * that never ran an agent (missing hand-off file, worktree setup) records the
 * `error` message only.
 */
async function finalizeFailedRun(
	runId: string | undefined,
	outcome: JobOutcome,
	err: unknown,
	// Present only for the in-worker phase-failure path: lets a user-terminated
	// run reconcile its checkout (`src/worktree/termination-cleanup.ts`) now that
	// its agent has exited, so the persisted recovery record matches what was left
	// on disk. Omitted for a pre-run deferral (a `phase-deferred` outcome that
	// never provisioned a worktree).
	reconcile?: { project: ProjectConfig; taskId: string; worktrees?: GitWorktreeManager },
	// The settle's atomic guard ({@link CompleteRunInput.fromStatus}), supplied by
	// the one caller whose write races another party's — see `deferBeforeRun`.
	fromStatus?: RunStatus,
): Promise<void> {
	const agent = err instanceof AgentRunError ? err.agent : undefined;
	if (outcome.status === 'phase-deferred') {
		await finalizeRun(
			runId,
			{
				// A Tier 2 continuation settles as its own retry-pending status (issue
				// #503) so every read model can tell "waiting to resume its session" from
				// "waiting to continue from a checkpoint" — the latter having no session id
				// at all. The checkpoint travels onto the row so the API/dashboard can show
				// the recorded remainder without reading a (possibly remote) worker's disk.
				// A checkpoint continuation lost with its transport (issue #1138) stays
				// `checkpointed`: its retry is the same continuation, and "Retry now"
				// derives `recoveryMode: 'checkpoint'` from this status.
				status:
					outcome.checkpoint || outcome.carriedContinuation === 'checkpoint'
						? 'checkpointed'
						: 'deferred',
				error: outcome.reason,
				nextRetryAt: outcome.pendingDispatch ? null : new Date(Date.now() + outcome.retryDelayMs),
				...agentColumns(agent),
				// Persist the session id the run captured so the retry can resume it —
				// for claude the id it assigned/echoed, for codex/agy the id captured
				// from their output/store. `null` when not resumable, or when the run
				// created no session to resume (retry then starts from scratch) — which
				// includes every checkpoint continuation. A session continuation lost
				// with its transport (issue #1138) leaves the column untouched: the row's
				// id is the session its retry re-enters, and clearing it would make "Retry
				// now" start the run over. A carried retry also spends no further Tier 2
				// continuation — `checkpoint`/`continuationCount` stay unset, so the row
				// keeps the checkpoint being continued.
				agentSessionId:
					outcome.carriedContinuation === 'session'
						? undefined
						: outcome.resumable
							? (agent?.sessionId ?? null)
							: null,
				checkpoint: outcome.checkpoint,
				continuationCount: outcome.continuationCount,
				continuationProgressCount: outcome.continuationProgressCount,
				continuationNoProgressStreak: outcome.continuationNoProgressStreak,
				fromStatus,
			},
			agent,
		);
		// Every deferral that hands its retry a checkout to adopt records *where* that
		// checkout is (issue #567), so the continuation is offered only to that machine
		// instead of being started over on whichever worker is free. Unreachable for a
		// guarded settle: the one caller that passes `fromStatus` is the pre-run
		// deferral, which preserves no checkout at all.
		//
		// A continuation lost with its transport (issue #1138) re-records the pin too:
		// the retry carries the continuation, and a Tier 1 continuation's own re-bind
		// already dropped the sticky pin. `runs.worker_id` is the right machine here —
		// a continuation is only ever dispatched pinned to its preserved machine (an
		// unknown one is refused), and an unfederated run's `NULL` is ignored.
		if (
			outcome.resumable ||
			outcome.checkpoint ||
			outcome.resumeDelivery ||
			outcome.carriedContinuation
		) {
			await recordPreservedWorker(runId);
		}
		// The automatic retry of a run whose only preserved work is its provisioned
		// Implementation branch (issue #1257) continues on that branch, so it is pinned to
		// the machine holding it, exactly as a failed settle pins it for "Retry now".
		if (outcome.preservedWorkRetry === 'branch') await recordBranchHolder(runId);
	} else if (outcome.status === 'phase-failed' && outcome.carriedContinuation) {
		// A lost continuation whose retry budget ran out (issue #1141) gives nothing up:
		// the preserved work is still on the machine that lost its transport. So the
		// settle omits `recovery` — a `null` write would drop `preservedWorkerId` — and
		// `agentSessionId`, re-records the pin exactly as the carried deferral does, and
		// "Retry now" continues there instead of starting the phase over. The checkpoint
		// is never written by a `failed` settle, so it survives as it is.
		await finalizeRun(
			runId,
			{
				status: 'failed',
				error: outcome.error,
				failureDiagnosis: outcome.failureDiagnosis,
				...agentColumns(agent),
			},
			agent,
		);
		await recordPreservedWorker(runId);
	} else if (outcome.status === 'phase-failed') {
		let recoveryVal: any = null;
		let sessionToRetain: string | null = null;
		// The recorded cancellation origin (issue #308), when this failure is a
		// cancellation: the object when the supported dashboard/API `terminate`
		// action recorded one, `null` for a marker-only (external/unknown)
		// cancellation, `undefined` when this failure isn't a cancellation at all
		// (leaves the column untouched — see `CompleteRunInput.cancellation`).
		let cancellationOrigin: CancellationOrigin | null | undefined;
		let isCancelled = false;

		if (err instanceof BlockedRecoveryError) {
			recoveryVal = {
				state: 'blocked',
				blockedReason: err.reason,
			};
		} else {
			isCancelled = runId ? await isRunCancellationRequested(runId) : false;
			if (isCancelled && runId) {
				cancellationOrigin = await getRunCancellationOrigin(runId);
				const run = await getRunByIdFromDb(runId);
				const activeSessionId = agent?.sessionId ?? run?.agentSessionId ?? null;
				if (reconcile) {
					// The run has stopped (its agent exited): reconcile the checkout it
					// left behind. A running run owns its own worktree lease, so a present
					// lease never blocks removal (`stoppedRunHeldLease: true`).
					const worktrees = reconcile.worktrees ?? new GitWorktreeManager(reconcile.project);
					const result = await reconcileTerminatedWorktree(
						worktrees,
						reconcile.project.id,
						reconcile.taskId,
						activeSessionId,
						true,
					);
					if (result.outcome === 'preserved') {
						sessionToRetain = result.agentSessionId;
						recoveryVal = { state: 'preserved', agentSessionId: result.agentSessionId };
					} else if (result.outcome === 'blocked') {
						recoveryVal = { state: 'blocked', blockedReason: result.blockedReason };
					}
					// 'removed'/'absent': no recovery, no retained session — a session id
					// must never outlive the checkout it would have resumed.
				} else if (activeSessionId) {
					// Defensive fallback (no reconcile context): preserve the session as
					// before rather than silently dropping recoverable work.
					sessionToRetain = activeSessionId;
					recoveryVal = { state: 'preserved', agentSessionId: activeSessionId };
				}
			}
		}

		await finalizeRun(
			runId,
			{
				status: 'failed',
				error: outcome.error,
				agentSessionId: sessionToRetain,
				recovery: recoveryVal,
				cancellation: cancellationOrigin,
				failureDiagnosis: outcome.failureDiagnosis,
				...agentColumns(agent),
			},
			agent,
		);
		// A cancellation that kept the checkout for its session leaves the same
		// machine-local state a deferral does, so it pins the same way (issue #567).
		if (recoveryVal?.state === 'preserved') await recordPreservedWorker(runId);
		// A terminal failure Tier 2 judged continuable left this phase's checkpoint in a
		// preserved checkout (issue #1219), so it is pinned the same way, after the
		// `null` write above that would otherwise erase it. `runs.worker_id` is the right
		// machine: a continuation is only ever dispatched pinned to its preserved
		// machine, and a first attempt preserved its own checkout. A cancellation is
		// left to the reconcile above, which decides that checkout's fate.
		if (outcome.preservesCheckpoint && !isCancelled) await recordPreservedWorker(runId);
		// An Implementation attempt that provisioned its task branch leaves that branch
		// on its own machine whatever became of the checkout, and "Retry now" reuses it
		// (issue #1197). So the holder is re-recorded after the `null` write above;
		// the repository write is a no-op unless the stored payload records the branch.
		if (outcome.phase === 'implementation') await recordBranchHolder(runId);
	}
}

/**
 * Record the machine holding the checkout this settle preserved (issue #567).
 * Best-effort, exactly like {@link finalizeRun}: run tracking must never fail a
 * settled pipeline run, and a missing pin only costs the *next* continuation its
 * routing guarantee rather than corrupting anything.
 */
async function recordPreservedWorker(runId: string | undefined): Promise<void> {
	if (!runId) return;
	try {
		await recordRunPreservedWorker(runId);
	} catch (err) {
		logger.error('Failed to record the worker holding the preserved checkout (continuing)', {
			runId,
			error: describeError(err),
		});
	}
}

/**
 * Record the machine holding this run's provisioned Implementation branch (issue
 * #1197). Best-effort, exactly like {@link recordPreservedWorker}.
 */
async function recordBranchHolder(runId: string | undefined): Promise<void> {
	if (!runId) return;
	try {
		await recordRunBranchHolder(runId);
	} catch (err) {
		logger.error('Failed to record the worker holding the provisioned task branch (continuing)', {
			runId,
			error: describeError(err),
		});
	}
}

/**
 * Settle the run a **continuation** carries when the eligibility gate's bounded
 * budget runs out on `preserved-worker-unknown` (issue #954), or on the bounded wait
 * for a pinned machine that lost its transport (issue #1141).
 *
 * The gate refuses before {@link tryCreateRun}, so this dispatch has no run row
 * of its own and {@link finalizeFailedRun} above is handed `undefined` and
 * no-ops. That is right for the *wait* — writing onto the carried row would
 * clobber the `checkpointed` status and session id it exists to hold — but the
 * exhausted budget is that row's ending, and leaving it retry-pending is not a
 * cosmetic gap: a retry-pending run with no active dispatch is precisely what
 * the reconciler's orphan backfill repairs, so the row it left behind is
 * re-dispatched and refused again, for good.
 *
 * Scoped to this one reason deliberately. It is the only refusal whose premise
 * is that the record needed to continue was never written, so clearing the
 * retry-shaped columns ({@link failRunFromStatus} nulls `nextRetryAt` and
 * `agentSessionId`) gives up nothing that could have been used — where an
 * exhausted *structural* refusal (consent revoked, enrollment suspended) is
 * about a machine an operator can still fix, and its row must stay resumable.
 * `recovery` is left untouched for the same reason it is on the board-retirement
 * path: this settle gives no checkout up, so it must not erase what the row
 * records about one — an `abandonedWorkerId` a later "Reset & restart" reads, or
 * a pin some other attempt manages to write.
 *
 * The lost-machine wait (issue #1141) is the opposite case, and settles the other
 * way: its machine *is* recorded and the work is still on it, so the row must stay
 * exactly as resumable as it was. {@link failRunFromStatus} would null the session a
 * session continuation re-enters, so it settles through {@link completeRun} instead,
 * which leaves every column it is not handed — `recovery` (and with it the pin),
 * `checkpoint`, `agentSessionId` — untouched, and clears only `nextRetryAt`.
 *
 * Best-effort like every other run-tracking write here: the dispatch has already
 * failed and the board comment is already posted, so a DB hiccup logs rather
 * than rethrowing into a BullMQ retry.
 */
async function failCarriedRunAfterGateRefusal(
	runId: string | undefined,
	job: SwarmJob,
	outcome: JobOutcome,
	err: unknown,
): Promise<void> {
	if (runId || !job.runId || outcome.status !== 'phase-failed') return;
	if (!(err instanceof WorkerIneligibleError)) return;
	const lostMachine = isLostPreservedWorkerWait(err);
	if (err.reason !== 'preserved-worker-unknown' && !lostMachine) return;
	try {
		if (lostMachine) {
			await completeRun(job.runId, {
				status: 'failed',
				error: outcome.error,
				nextRetryAt: null,
				failureDiagnosis: outcome.failureDiagnosis,
			});
		} else {
			await failRunFromStatus(job.runId, outcome.error, undefined, outcome.failureDiagnosis);
		}
	} catch (dbErr) {
		logger.error(
			'Failed to settle the continuation run refused by the dispatch gate (continuing)',
			{
				runId: job.runId,
				reason: err.reason,
				error: describeError(dbErr),
			},
		);
	}
}

/**
 * The run's engine/exit/timing columns, pulled from a captured agent result — or from
 * the stand-in a control-plane settle rebuilt out of a worker's terminal frame.
 *
 * A field that (possibly stand-in) result never learned is `undefined` here and is
 * dropped by {@link completeRun}, leaving the column exactly as it was: unknown is
 * expressed by `exit_code`/`duration_ms` staying NULL, so an older worker's
 * metadata-less frame degrades to "unknown" rather than asserting "exit 1, 0 ms, did
 * not time out" over the reason the same settle wrote into `error` (issue #596).
 */
function agentColumns(agent: ReportedAgentResult | undefined): Partial<CompleteRunInput> {
	return {
		engine: agent?.cli,
		exitCode: agent?.exitCode,
		timedOut: agent?.timedOut,
		durationMs: agent?.durationMs,
		usage: agent?.usage,
	};
}

/**
 * After a PM-driven phase's own `autoAdvance` moves the item to a status that
 * starts the *next* phase (currently only Planning → "ToDo" → Implementation,
 * `src/pm/pipeline.ts`), self-enqueue a synthetic board-status job for it
 * instead of waiting on the provider's webhook echo of that move.
 *
 * The router's loop-prevention gate (`PMRouterAdapter.isSelfAuthored`)
 * drops *every* board status-change webhook authored by a SWARM persona —
 * correctly, since that's exactly the feedback loop it exists to break. But
 * Planning moves its own card using the `implementer` persona
 * (`src/integrations/scm/github/personas.ts`), the very identity that move's
 * webhook gets checked against — so the direct webhook for this transition is
 * dropped every time, and the pipeline previously advanced only when some
 * other, differently-attributed webhook for the same item happened to arrive
 * later (an unbounded wait — confirmed live: an item sat in "ToDo" for hours
 * with Implementation never dispatching). This bypasses the router and webhook
 * entirely — a manual/synthetic job with no `deliveryId`, exactly the
 * `enqueueJob` carve-out already documented in `src/queue/producer.ts` — and
 * drives it through the *same* trigger-match → authoritative-re-read → dedup
 * path a real webhook would, so "which phase does this status start" is
 * resolved in exactly one place.
 *
 * Best-effort: a failure to self-enqueue is logged, not thrown, so it can't
 * turn an already-succeeded phase into a failed job — worst case the item is
 * left exactly where the phase left it, same as before this existed.
 */
async function selfEnqueueNextPhase(
	project: ProjectConfig,
	itemId: string,
	movedTo: PmStatusKey | undefined,
): Promise<void> {
	if (!movedTo) return;
	const nextPhase = resolvePipelinePhaseForStatusKey(movedTo);
	if (!nextPhase) return;

	try {
		// The synthetic event is the *provider's* to shape: assembling one needs its
		// own board mapping, so it comes off the adapter rather than being built from
		// `project.pm`'s provider config here (ai/RULES.md §2).
		const job: SwarmJob = {
			type: 'pm',
			providerId: project.pm.type,
			projectId: project.id,
			event: requireProjectPMAdapter(project).synthesizeStateChange(project, itemId),
			// The repository the *completed* phase ran in, carried rather than re-derived
			// (issue #686 phase 2). Load-bearing: without it an auto-advanced next phase
			// would silently jump back to the project's default entry. This path needs no
			// board read to answer — the run's own scoped project already names it.
			repository: project.repo,
		};
		await createAndPublishDispatch({
			projectId: project.id,
			jobPayload: job,
			priority: priorityFor(job) ?? 0,
			source: 'synthetic',
		});
		logger.debug('pm-status: self-enqueued next phase after auto-advance', {
			projectId: project.id,
			itemId,
			movedTo,
			nextPhase,
		});
	} catch (err) {
		logger.error('Failed to self-enqueue next phase after auto-advance', {
			projectId: project.id,
			itemId,
			movedTo,
			nextPhase,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Persist a durable merge dispatch after an eligible Review approval (issue
 * #292). The eligibility gate lives here, at the composition root, so pipeline
 * code neither merges nor schedules queue work (`ai/RULES.md` §2): only a
 * completed Review run's submitted `approve` verdict, with merge automation on for
 * the PR's repository (`repositories[].autoMerge`, scoped onto `project.autoMerge`
 * since issue #1066), requests a merge — the sole
 * eligibility rule (issue #235); Respond-to-review's own outcomes never do.
 * Execution happens later, when the dispatch's wake-up is claimed
 * (`processMergeAutomationDispatch`), never inline in the Review job.
 */
async function requestMergeAutomationIfEligible(
	trigger: TriggerResult,
	project: ProjectConfig,
	runId: string | undefined,
	verdict: ReviewVerdict | undefined,
): Promise<void> {
	if (trigger.phase !== 'review') return;
	if (verdict !== 'approve') return;
	if (project.autoMerge !== true) return;
	if (!runId) {
		// The dispatch's dedup identity and outcome persistence both key on the
		// Review run row; without one (a degraded `tryCreateRun`) there is no safe
		// way to carry the intent — surface the miss instead of merging blindly.
		logger.warn('Review approval eligible for merge automation, but no run row exists — skipping', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
		return;
	}
	await requestMergeAutomationForApproval(
		project,
		runId,
		trigger.taskId,
		trigger.prNumber,
		trigger.headSha,
	);
}

/**
 * Hand a `no-fix` Respond-to-CI run's pull request back to Review (issue #841).
 *
 * The phase pushes nothing when it concludes the red check is not this PR's
 * fault, so no new `check_suite` event is ever produced and the `pr-review`
 * trigger — which only re-enters on a green `checks` event — would leave the PR
 * parked in review limbo. One synthetic recovery dispatch for the same
 * (project, PR, head SHA) re-enters that handler carrying the marker that tells
 * it this red was already adjudicated (`../dispatch/ci-no-fix-recovery.ts`,
 * which also states why the recovery is bounded).
 *
 * Scheduled here rather than inside the phase, deliberately: queue work belongs
 * at the composition root (`ai/RULES.md` §2, and see
 * {@link requestMergeAutomationIfEligible}'s own comment), the DB-free worker
 * has no queue to enqueue onto at all, and unlike the `fixed` Respond-to-review
 * follow-up (`scheduleFollowUpReview`) this needs no new `/worker/delivery/*`
 * route — the outcome rides back on the ordinary result frame.
 *
 * Best-effort, exactly like {@link selfEnqueueNextPhase}: a scheduling failure
 * is logged, never thrown, so it cannot turn an already-succeeded phase into a
 * failed job.
 */
async function scheduleCiRecoveryIfNoFix(
	trigger: TriggerResult,
	project: ProjectConfig,
	result: PhaseRunResult,
): Promise<void> {
	if (trigger.phase !== 'respond-to-ci') return;
	if (result.ciOutcome !== 'no-fix') return;
	// Nothing to hand back to.
	if (project.pipeline?.review?.enabled === false) {
		logger.debug('respond-to-ci: no-fix recovery skipped — Review is disabled for this project', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
		return;
	}
	try {
		await scheduleCiNoFixRecovery({
			project,
			prNumber: trigger.prNumber,
			prBranch: trigger.prBranch,
			headSha: trigger.headSha,
		});
		logger.info('respond-to-ci: no-fix — scheduled the hand-back to Review', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
		});
	} catch (err) {
		logger.error('Failed to schedule the no-fix hand-back to Review', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			headSha: trigger.headSha,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Hand a Resolve-conflicts catch-up pass's result back to the merge dispatch that
 * asked for it (issue #1117) — the worker-side branch update merge automation
 * falls back to when the provider cannot update a branch itself.
 *
 * Here, at the composition root, for the reason {@link scheduleCiRecoveryIfNoFix}
 * states: the DB-free worker that ran the pass has no database to reach the merge
 * dispatch through, so what it produced rides back on the ordinary result frame
 * and the control plane adopts it. Best-effort and never thrown — the merge
 * dispatch's own bounded wait is what covers a hand-back that did not land.
 */
async function handBackWorkerBranchUpdate(
	trigger: TriggerResult,
	project: ProjectConfig,
	result: PhaseRunResult,
): Promise<void> {
	if (trigger.phase !== 'resolve-conflicts' || !trigger.mergeCatchUp) return;
	if (!result.mergeCatchUp) {
		// A worker predating the catch-up mode ran an ordinary resolution instead.
		logger.warn('resolve-conflicts: the catch-up pass reported no branch-update result', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			reviewRunId: trigger.mergeCatchUp.reviewRunId,
		});
		return;
	}
	try {
		await adoptWorkerBranchUpdate({
			project,
			reviewRunId: trigger.mergeCatchUp.reviewRunId,
			headSha: trigger.mergeCatchUp.headSha,
			outcome: result.mergeCatchUp,
		});
	} catch (err) {
		logger.error('Failed to hand the worker-side branch update back to merge automation', {
			projectId: project.id,
			prNumber: trigger.prNumber,
			reviewRunId: trigger.mergeCatchUp.reviewRunId,
			error: describeError(err),
		});
	}
}

/**
 * Supersede the approvals merge automation refused at the head a successful
 * Resolve-conflicts run just moved the pull request off (issue #1445,
 * `../dispatch/base-push-supersession.ts`), so a red-refused approval stops
 * spending a review-cap slot once SWARM's own base merge has replaced its head.
 *
 * `trigger.headSha` is the head the phase checked out, and a successful
 * resolution always pushes a merge commit on top of it. A catch-up pass is left
 * out: it is merge automation's own branch update, settled through
 * {@link handBackWorkerBranchUpdate}, which supersedes on that path itself.
 * Here, at the composition root, for the reason {@link scheduleCiRecoveryIfNoFix}
 * states. Never throws.
 */
async function supersedeApprovalsAfterConflictPush(
	trigger: TriggerResult,
	project: ProjectConfig,
): Promise<void> {
	if (trigger.phase !== 'resolve-conflicts' || trigger.mergeCatchUp) return;
	await supersedeApprovalsParkedAtHead({
		project,
		prNumber: trigger.prNumber,
		fromHeadSha: trigger.headSha,
		cause: 'resolve-conflicts',
	});
}

/**
 * The eligibility rule itself, split out of {@link requestMergeAutomationIfEligible}
 * so it can be honoured for an approval read back off the review-verdict ledger
 * rather than off a phase result (issue #815) — without inventing a `TriggerResult`
 * to carry it. The decision (the PR's repository's `autoMerge`) therefore stays
 * in one place whichever path establishes the approval.
 */
async function requestMergeAutomationForApproval(
	project: ProjectConfig,
	reviewRunId: string,
	taskId: string,
	prNumber: string,
	approvedHeadSha: string,
): Promise<void> {
	if (project.autoMerge !== true) return;
	await requestMergeAutomation({ project, reviewRunId, taskId, prNumber, approvedHeadSha });
}

/**
 * The outcome an already-finished run must be recorded with when its triggering
 * event is redelivered and re-evaluates to no-trigger (issue #815).
 */
interface CompletedNoTriggerOutcome {
	verdict: ReviewVerdict;
	ordinal: number;
	automationOutcome?: ReviewAutomationOutcome;
	taskId: string;
	prNumber: string;
	headSha: string;
}

/**
 * Resolve the *already-successful* outcome behind a `!trigger` redelivery, or
 * `undefined` when the work genuinely never happened (issue #815).
 *
 * A rate-limit retry re-evaluates its original event through the trigger registry,
 * and a Review whose verdict was already submitted is correctly declined by
 * `reserveDurableReviewSlot` (`src/triggers/handlers/review.ts`) — the designed
 * idempotency. Without this read, that case and "there was nothing to do" landed
 * on the same hard-coded `failed`, so a genuinely approved PR was reported as an
 * errored run *and* silently lost the merge automation its approval had earned
 * (seen live on PR #809: approved and mergeable, run recorded `failed`, no
 * `merge-automation` dispatch).
 *
 * Review is the only phase with a durable record of its own completion (the
 * `review_verdicts` ledger, issue #235), so this answers for Review alone — see
 * the per-phase note at the call site for why the others are unaffected or
 * unanswerable today.
 *
 * Best-effort like the rest of run tracking: a failed read returns `undefined`
 * and falls back to today's `failed` settle rather than throwing out of
 * `processJob`.
 */
async function resolveCompletedNoTriggerOutcome(
	job: SwarmJob,
	project: ProjectConfig,
): Promise<CompletedNoTriggerOutcome | undefined> {
	if (job.type !== 'scm' || !job.runId) return undefined;
	const prNumber = job.event.workItemId;
	const headSha = job.event.headSha;
	if (!prNumber || !headSha) return undefined;
	try {
		const run = await getRunByIdFromDb(job.runId);
		// The phase check is what stops a Respond-to-review / Respond-to-CI
		// continuation for the *same* PR+head from adopting the Review's verdict —
		// the ledger slot exists for that head too, but it is not their record.
		// `isPipelineRun` (issue #971) beside the phase check: a maintenance run carries
		// no task id for the outcome below to name, and the phase check already excludes
		// it — this is what makes that a fact the compiler knows.
		if (!run || !isPipelineRun(run) || run.phase !== 'review' || run.prNumber !== prNumber) {
			return undefined;
		}
		// `project` is already scoped to the job's repository (`repositoryForJob`),
		// so this is the same `(repo, PR, head)` triple the dedup key in
		// {@link settleNoTriggerDelivery} is built from — two repositories of one
		// project sharing a PR number cannot cross over.
		const slot = await getSubmittedReviewSlot({
			projectId: project.id,
			repository: project.repo,
			prNumber,
			headSha,
		});
		if (!slot) return undefined;
		// Pre-#470 rows can still hold the retired `comment` value, which is not a
		// `ReviewVerdict` and must not be written back onto the run.
		const verdict = REVIEW_VERDICTS.find((candidate) => candidate === slot.verdict);
		if (!verdict) return undefined;
		return {
			verdict,
			ordinal: slot.ordinal,
			// The same derivation `runReviewPhase` uses (`src/pipeline/review.ts`), so
			// the row ends up identical to what the original completion would have written.
			automationOutcome: isCapReachingRequestChanges(slot.ordinal, verdict)
				? 'manual-intervention-required'
				: undefined,
			taskId: run.taskId,
			prNumber,
			headSha,
		};
	} catch (err) {
		logger.debug('Could not resolve an already-completed outcome for a no-trigger redelivery', {
			runId: job.runId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * The failure comment's generic recovery line, unless the diagnosis makes it
 * wrong: an Implementation that found nothing to deliver (issue #1335) has moved
 * its card to Backlog, and re-triggering it would find nothing to change again, so
 * the diagnosis below carries the advice instead.
 */
function recoveryLine(failureDiagnosis: FailureDiagnosis | undefined): string {
	if (failureDiagnosis?.kind === 'nothing-to-deliver')
		return "The agent's full output is in the worker logs.";
	return "This item hasn't moved. Re-trigger the phase once the cause is addressed; the agent's full output is in the worker logs.";
}

/**
 * The comment SWARM posts on a work item's backing Issue when its phase fails
 * terminally. It names the phase and carries the failure message so a human
 * watching the board sees *why* the item stalled without digging through worker
 * logs — a failed phase leaves the item where it is (typically "In progress"),
 * so until now the failure had no board-visible signal at all.
 */
export function phaseFailureCommentBody(
	phase: TriggerPhase,
	error: string,
	failureDiagnosis?: FailureDiagnosis,
): string {
	const lines = [
		'## ⚠️ SWARM run failed',
		'',
		phase === 'resolve-problem'
			? 'SWARM’s **Resolve problem** attempt on a failed run of this item did not get the pipeline moving again — a person needs to look.'
			: `The **${phase}** phase did not complete — no result was produced.`,
		'',
		'```',
		error,
		'```',
		'',
		recoveryLine(failureDiagnosis),
	];
	if (failureDiagnosis) {
		lines.push(
			'',
			`### ${failureDiagnosis.title}`,
			'',
			failureDiagnosis.message,
			failureDiagnosis.recovery,
		);
	}
	lines.push('', '---', SWARM_GENERATED_FOOTER);
	return lines.join('\n');
}

/**
 * Post a phase-failure comment on the backing Issue of a work-item-carrying
 * phase (planning/implementation) or on the backing PR of a PR-driven phase
 * (review/respond-*). Best-effort: a failed comment is swallowed and logged so
 * it can't mask the phase failure it's reporting (the same swallow-and-log
 * contract the phases use for worktree cleanup).
 */
async function reportPhaseFailureToBoardOrPr(
	trigger: TriggerResult,
	project: ProjectConfig,
	error: string,
	failureDiagnosis?: FailureDiagnosis,
): Promise<void> {
	try {
		const body = phaseFailureCommentBody(trigger.phase, error, failureDiagnosis);
		if (trigger.phase === 'resolve-problem') {
			// The failed run's (or the stuck ticket's) own item: its board card when it
			// had one, else the pull request it acted on (issues #1395, #1425). The card
			// is commented on, never moved.
			if (trigger.workItemId) {
				const commentId = await requireProjectPMProvider(project).addComment(
					trigger.workItemId,
					body,
				);
				logger.debug('Posted Resolve problem failure comment to the board item', {
					projectId: project.id,
					failedRunId: trigger.failedRunId,
					ticketTaskId: trigger.ticket?.taskId,
					workItemId: trigger.workItemId,
					commentId,
				});
			} else if (trigger.prNumber) {
				const scm = requireProjectSCMProvider(project);
				await scm.commentOnPullRequest(project, Number(trigger.prNumber), body);
			}
			return;
		}
		if ('workItem' in trigger) {
			const pm = requireProjectPMProvider(project);
			const commentId = await pm.addComment(trigger.workItem.id, body);
			logger.debug('Posted phase-failure comment to the board item', {
				projectId: project.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				workItemId: trigger.workItem.id,
				commentId,
			});
		} else if ('prNumber' in trigger) {
			const scm = requireProjectSCMProvider(project);
			const commentId = await scm.commentOnPullRequest(project, Number(trigger.prNumber), body);
			logger.debug('Posted phase-failure comment to the PR', {
				projectId: project.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				prNumber: trigger.prNumber,
				commentId,
			});
		}
	} catch (commentErr) {
		logger.error('Failed to post phase-failure comment', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			error: commentErr instanceof Error ? commentErr.message : String(commentErr),
		});
	}
}

/**
 * The comment SWARM posts when a job is killed by the queue itself — a *stalled*
 * job (BullMQ reclaimed it because the worker couldn't renew its lock in time)
 * rather than a phase that ran and failed. Unlike {@link phaseFailureCommentBody}
 * this can't name the phase's own error (there isn't one — the queue gave up on
 * the job), so it explains the interruption and carries the queue's message.
 *
 * Crucially it does *not* claim the run produced nothing: a stall is the queue
 * abandoning the job, not the phase's process dying, so the orphaned agent run
 * often keeps going and posts its result *after* the queue reclaimed the job —
 * observed live: a Review job reclaimed as stalled still submitted its approval
 * ~2.5 min later. So the wording covers both outcomes (recovered vs genuinely
 * lost) rather than telling a human to re-trigger a phase that already finished.
 */
export function interruptedRunCommentBody(error: string): string {
	return [
		'## ⚠️ SWARM run interrupted',
		'',
		'A SWARM run for this item was reclaimed by the queue as *stalled* — the worker ' +
			'could not renew the job’s lock in time (an overloaded, restarted, or crashed worker).',
		'',
		'```',
		error,
		'```',
		'',
		'The run may have finished anyway after the queue gave up: if a result already ' +
			'appeared for it (a review, a plan, a PR comment, a moved card), it recovered and no ' +
			'action is needed. If nothing appeared, re-trigger the phase once the worker is healthy ' +
			'(move the card, re-open/push the PR, or re-run its checks).',
		'',
		'---',
		SWARM_GENERATED_FOOTER,
	].join('\n');
}

/**
 * Leave a board-visible trace when a job is failed by the queue *outside*
 * `processJob` — a stalled job (lock lost → reclaimed; `maxStalledCount: 0` fails
 * it terminally with no retry). Those never reach {@link handlePhaseFailure}, so
 * without this the run vanishes into the worker log with nothing on the board.
 * Called from the entrypoint's `failed` handler with the raw job data.
 *
 * Best-effort and fully self-contained: it re-validates the (Redis-round-tripped)
 * job data, resolves the project itself, and swallows every error — a failure to
 * comment must not throw out of an event handler. The target is derived straight
 * from the job's event (no trigger re-dispatch, which would re-run dedup claims
 * and API calls): a board event → the work item (Issue) via the PM provider; a
 * PR/check event → the PR via the provider the job itself names (the PM provider
 * has no PR-number → comment mapping, mirroring {@link reportPhaseFailureToBoard}).
 */
export async function reportInterruptedJobToBoard(jobData: unknown, error: string): Promise<void> {
	let job: SwarmJob;
	try {
		job = SwarmJobSchema.parse(jobData);
	} catch (parseErr) {
		logger.warn('Interrupted-job report: job data did not validate — skipping comment', {
			error: parseErr instanceof Error ? parseErr.message : String(parseErr),
		});
		return;
	}

	try {
		// Scoped to the job's own repository (issue #684 phase 2), so the PR comment
		// below is posted on the repository the interrupted work was for. A project
		// that no longer owns it throws, which the surrounding catch logs — this is a
		// best-effort courtesy comment, never a place to fail a job from.
		const project = await findProjectByIdFromDb(job.projectId, repositoryForJob(job));
		if (!project) {
			// Unknown project (deleted mid-flight, or the non-stall `processJob` throw
			// that also lands here) — nothing to comment on.
			logger.debug('Interrupted-job report: project not found — skipping comment', {
				projectId: job.projectId,
			});
			return;
		}

		// A merge-automation dispatch has no board item and posts nothing — its
		// outcome is already visible on the Review run and the dispatch record.
		if (job.type === 'merge-automation') {
			logger.debug('Interrupted-job report: merge-automation dispatch — skipping comment', {
				projectId: job.projectId,
				prNumber: job.prNumber,
			});
			return;
		}

		// A Resolve problem dispatch (issue #1395) is about a failed run, and its outcome
		// is on its own run row; a stalled attempt is not the work item's news.
		if (job.type === 'resolve-problem') {
			logger.debug('Interrupted-job report: resolve-problem dispatch — skipping comment', {
				projectId: job.projectId,
				failedRunId: job.failedRunId,
			});
			return;
		}

		// A worker-update dispatch names no board item and no pull request either
		// (issue #972) — it is about a machine. Its outcome is visible on the machine's
		// own `runs` row and on the dispatch record.
		if (job.type === 'worker-update') {
			logger.debug('Interrupted-job report: worker-update dispatch — skipping comment', {
				projectId: job.projectId,
				workerId: job.workerId,
			});
			return;
		}

		const body = interruptedRunCommentBody(error);

		if (job.type === 'pm') {
			const pm = requireProjectPMProvider(project);
			const commentId = await pm.addComment(job.event.itemId, body);
			logger.info('Posted interrupted-run comment on board item', {
				projectId: project.id,
				itemId: job.event.itemId,
				commentId,
			});
			return;
		}

		const prNumber = job.event.workItemId;
		if (!prNumber) {
			logger.debug('Interrupted-job report: SCM job carries no PR/issue number — skipping', {
				projectId: project.id,
				eventKind: job.event.kind,
			});
			return;
		}
		// The job carries the provider its own ingress wrote, so resolve by that id
		// rather than by project — the event-accurate lookup (issue #385's pattern).
		const scm = requireSCMProvider(job.providerId);
		const commentId = await scm.commentOnPullRequest(project, Number(prNumber), body);
		logger.info('Posted interrupted-run comment on PR', {
			projectId: project.id,
			prNumber,
			commentId,
		});
	} catch (commentErr) {
		logger.error('Failed to post interrupted-run comment', {
			projectId: job.projectId,
			error: commentErr instanceof Error ? commentErr.message : String(commentErr),
		});
	}
}

/**
 * Process one dequeued job end to end.
 *
 * A job no handler claims completes as `no-trigger`. A job whose phase ran but
 * failed — the agent exited non-zero, a hand-off file was missing, or worktree
 * setup failed — completes as `phase-failed` rather than throwing: an agent run
 * isn't idempotent, so a BullMQ retry storm is worse than surfacing the failure
 * in the outcome (the phase already logs the agent's own stdout/stderr, and
 * reporting to the PM board is the phase's job). The one thing that still
 * throws is an unknown project — infrastructure the job can't proceed without.
 *
 * The exception to "failed phases don't retry" is a deferrable
 * {@link AgentRunError}: a usage/session-limit hit (classified `rate-limit`,
 * issue #91) or a run the worker itself cancelled (classified `aborted` — the
 * *worker* shutting down while a phase was mid-run, e.g. a dev `--watch`
 * restart, a deploy, or a graceful SIGTERM/SIGINT; confirmed live when
 * unrelated code edits during active development kept restarting the worker
 * mid-review and permanently failing it, since a SIGTERM-killed run doesn't
 * look like a rate limit and there was no other path back to `phase-deferred`).
 * Either way the agent never did any *lasting* work of its own accord, so
 * instead of `phase-failed` this returns `phase-deferred` with a delay, and the
 * worker entrypoint re-enqueues the job once it's safe to retry. Capped at
 * {@link MAX_RATE_LIMIT_RETRIES} so a persistent limit — or a job that reliably
 * crashes the worker — eventually surfaces as a real failure.
 *
 * `signal` is the worker's shutdown signal: aborting kills a running agent CLI
 * (SIGTERM→SIGKILL) so graceful shutdown doesn't hang behind a long run.
 */
function buildTriggerContext(
	job: ScmWebhookJob | PmWebhookJob,
	project: ProjectConfig,
	dispatchId: string,
	noteDecline: (decline: TriggerDecline) => void,
): TriggerContext {
	return job.type === 'scm'
		? {
				project,
				dispatchId,
				noteDecline,
				deliveryId: job.deliveryId,
				recheckAttempt: job.recheckAttempt,
				readFailureRecheckAttempt: job.readFailureRecheckAttempt,
				rateLimitRetryAttempt: job.rateLimitRetryAttempt,
				runId: job.runId,
				continuationDispatchClaimed: job.continuationDispatchClaimed,
				forcedReReview: job.forcedReReview,
				ciNoFixRecovery: job.ciNoFixRecovery,
				approvedHeadOperatorRetry: job.approvedHeadOperatorRetry,
				mergeCatchUp: job.mergeCatchUp,
				source: 'scm',
				providerId: job.providerId,
				event: job.event,
				// The composition root resolves the concrete provider exactly once, from
				// the registry, so no trigger handler ever names one (ai/RULES.md §2).
				scm: requireSCMProvider(job.providerId),
			}
		: {
				project,
				dispatchId,
				noteDecline,
				deliveryId: job.deliveryId,
				recheckAttempt: job.recheckAttempt,
				rateLimitRetryAttempt: job.rateLimitRetryAttempt,
				runId: job.runId,
				continuationDispatchClaimed: job.continuationDispatchClaimed,
				resumePmPhase: job.resumePmPhase,
				source: 'pm',
				providerId: job.providerId,
				event: job.event,
				// Same as the SCM branch: the composition root resolves the concrete
				// provider exactly once, from the registry, so no trigger handler ever
				// names one (ai/RULES.md §2).
				pm: requireProjectPMProvider(project),
			};
}

/**
 * The work item the automation-label gate judges a dispatch on, or `undefined`
 * when there is none to judge.
 *
 * A board-driven phase carries its item on the trigger. The four SCM
 * continuation phases (Review, Respond-to-review, Respond-to-CI,
 * Resolve-conflicts) carry a pull request instead, so their item is resolved
 * from the board here (issue #354) — through the PM contract and the PR's task
 * branch, never a provider-specific URL shape (ai/RULES.md §2). Costs one board
 * read per SCM dispatch; the gate calls it only while either work-item gate (the
 * automation label, the required assignee) is enabled.
 *
 * **Fails open**: an unlinked PR, a branch that is not a task branch of the repository,
 * an unreadable board, and an unresolvable PM provider all return `undefined`,
 * which the gate treats as eligible. A board blip must never wedge review/CI work.
 */
async function resolveGatedWorkItem(
	project: ProjectConfig,
	trigger: TriggerResult,
): Promise<WorkItem | undefined> {
	if ('workItem' in trigger) return trigger.workItem;
	// Resolve problem (issue #1395) acts on SWARM's record of a failed run, not on its
	// work item, and a failed run had already passed these gates to exist at all.
	if (trigger.phase === 'resolve-problem') return undefined;
	const logContext = {
		projectId: project.id,
		phase: trigger.phase,
		taskId: trigger.taskId,
		prNumber: trigger.prNumber,
	};
	// SWARM opens every PR from a branch it named and recorded, so the branch names the
	// task — through that record first, then the decode `src/pipeline/respond-to-review.ts`
	// performs for its board report (issue #1247), so a renamed pattern still finds it. Only an SCM artifact-number task id names an *issue* artifact; a
	// board-key task (`VT-1538`) has none, so its lookup tries the PR artifact alone.
	const branchTaskId = await findTaskIdForPrBranch(project, trigger.prBranch);
	try {
		return await findWorkItemForPullRequest(
			requireProjectPMProvider(project),
			{
				repository: project.repo,
				issueNumber:
					branchTaskId && isArtifactNumberTaskId(branchTaskId) ? branchTaskId : undefined,
				prNumber: trigger.prNumber,
			},
			logContext,
		);
	} catch (error) {
		// Only resolving the provider can throw — the lookup swallows its own board
		// errors — so this is a wiring/credential problem. Fail open all the same.
		logger.warn('Automation-label gate could not resolve the PM provider — dispatching anyway', {
			...logContext,
			error: describeError(error),
		});
		return undefined;
	}
}

/**
 * Settles a Resolve problem dispatch whose failed run may not be worked on (issue
 * #1395) — the project has not turned the phase on, the run is gone, or it is no
 * longer `failed`. Nothing ran and nothing was claimed, so this is the skip the
 * work-item gates settle with: a carried run is finalized with the reason, and the
 * dispatch completes `skipped-not-eligible`.
 */
async function skipResolveProblemDispatch(
	job: ResolveProblemJob,
	dispatch: DispatchRow,
	project: ProjectConfig,
	skip: ResolveProblemSkip,
): Promise<JobOutcome> {
	logger.info('Resolve problem skipped', {
		projectId: project.id,
		failedRunId: job.failedRunId,
		ticketTaskId: job.ticket?.taskId,
		redHead: job.redHead ? `#${job.redHead.prNumber}@${job.redHead.headSha}` : undefined,
		reason: skip.skip,
	});
	if (job.runId) {
		await finalizeRun(job.runId, { status: 'failed', error: skip.skip });
	}
	await tryCompleteDispatch(dispatch.id, 'skipped-not-eligible');
	return {
		status: 'skipped-not-eligible',
		phase: 'resolve-problem',
		taskId:
			skip.taskId ??
			job.ticket?.taskId ??
			job.redHead?.taskId ??
			job.failedRunId ??
			'resolve-problem',
		reason: skip.skip,
	};
}

/**
 * Settles a dispatch a work-item gate refused before anything ran (the
 * automation label, issue #131; the required assignee, issue #1165).
 *
 * A deferred run being retried after the item fell out of eligibility must not
 * sit in `deferred` forever, so it is finalized with the same honest reason, as
 * the `no-trigger` branch does. And a skipped phase consumes nothing, so every
 * handler-side claim this dispatch took before the gate is handed back: a later
 * eligible attempt must not be treated as a duplicate, remain blocked by a ledger
 * reservation, or spend a CI-fix attempt. A board-driven ticket's WIP slot is
 * freed too, since the item has left automation.
 */
async function skipIneligibleDispatch(
	job: SwarmJob,
	dispatch: DispatchRow,
	project: ProjectConfig,
	trigger: TriggerResult,
	reason: string,
): Promise<JobOutcome> {
	if (job.runId) {
		await finalizeRun(job.runId, { status: 'failed', error: reason });
	}
	if (trigger.phase === 'review' || trigger.phase === 'respond-to-ci') {
		await releaseReviewDispatch(
			buildReviewDispatchKey(project.repo, trigger.prNumber, trigger.headSha),
		);
	}
	if (trigger.phase === 'review') {
		await abandonReviewReservation(project, trigger.prNumber, trigger.headSha);
	}
	if (trigger.phase === 'resolve-conflicts') {
		await releaseConflictResolution(
			buildConflictResolutionKey(project.repo, trigger.prNumber, trigger.headSha, trigger.baseSha),
		);
	}
	if (trigger.phase === 'respond-to-ci') {
		await releaseRespondToCiAttempt(buildRespondToCiAttemptKey(project.repo, trigger.prNumber));
	}
	// A board-driven ticket that fell out of eligibility has left automation, so the
	// WIP slot it took on an earlier admission is freed now rather than at the next
	// slot sweep (issue #1189). Best-effort — `releaseTicketSlot` swallows its own
	// failures — so it never changes the skip.
	if (isBoardTrigger(trigger)) {
		await releaseTicketSlot(project.id, project.repo, trigger.taskId, 'automation-skip');
	}
	await tryCompleteDispatch(dispatch.id, 'skipped-not-eligible');
	return {
		status: 'skipped-not-eligible',
		phase: trigger.phase,
		taskId: trigger.taskId,
		reason,
	};
}

/**
 * The reason `workItem` fails the project's `pipeline.requireAssignee`, or
 * `undefined` when it passes (issue #1165). Logs the skip.
 *
 * **Fails open** when the requirement cannot be checked (an unresolvable
 * provider, a failed identity-link read), matching the automation-label gate.
 * That stays safe for the phases routed by assignment: Planning and
 * Implementation re-resolve the assignee in the eligibility gate, where a read
 * failure already becomes a token-free deferral.
 */
async function unmetAssigneeRequirement(
	project: ProjectConfig,
	trigger: TriggerResult,
	workItem: WorkItem,
): Promise<string | undefined> {
	const logContext = {
		projectId: project.id,
		phase: trigger.phase,
		taskId: trigger.taskId,
		workItemId: workItem.id,
	};
	let pm: PMProvider;
	let verdict: AssigneeRequirementVerdict;
	try {
		pm = requireProjectPMProvider(project);
		verdict = await checkAssigneeRequirement(workItem, pm);
	} catch (error) {
		logger.warn('Assignee requirement could not be checked — dispatching anyway', {
			...logContext,
			error: describeError(error),
		});
		return undefined;
	}
	if (verdict.satisfied) return undefined;
	// A provider that cannot model assignees makes the setting unsatisfiable for the
	// whole project — a misconfiguration, so it is a warning rather than routine.
	logger[verdict.cause === 'assignees-unsupported' ? 'warn' : 'info'](
		'Phase skipped — work item has no assignee linked to a SWARM user',
		{
			...logContext,
			cause: verdict.cause,
			assignees: workItem.assignees.map((a) => a.handle),
			pmProvider: pm.type,
		},
	);
	return verdict.message;
}

function isLaunchOrAuthenticationFailure(error: string): boolean {
	return /(?:failed to launch|\benoent\b|permission denied|\beacces\b|not authenticated|authentication (?:failed|required)|requires authentication|login required|please log in)/i.test(
		error,
	);
}

function knownFailureCondition(
	failureKind: AgentFailureKind | undefined,
	error: string,
): KnownFailureCondition | undefined {
	if (failureKind === 'rate-limit') return 'provider-rate-limit';
	if (failureKind === 'capacity') return 'provider-capacity';
	if (failureKind === 'aborted') return 'worker-shutdown';
	// A classified auth failure (issue #343) diagnoses off its kind, like the three
	// above, rather than depending on the exact wording of its message.
	if (failureKind === 'auth') return 'launch-or-authentication';
	// The only machine-scoped condition in this list (issue #1018): every eligible
	// worker has now failed to obtain the commit, so the run really has run out of
	// places to go and the diagnosis says what was missing rather than restating git's
	// `invalid reference`.
	if (failureKind === 'commit-unavailable') return 'commit-unavailable';
	// Keyed on the message, not the class (issue #1335): a DB-free worker's failure
	// arrives here as `AgentRunError{kind:'error'}` carrying the message alone.
	if (isImplementationNothingToDeliverFailure(error)) return 'nothing-to-deliver';
	// Keyed on the message for the same reason (issue #1422): the hand-off refusal
	// must read as a decision to make, not as a transient failure to retry past.
	if (isMergeVerificationRefusal(error)) return 'merge-verification-refused';
	if (isLaunchOrAuthenticationFailure(error)) return 'launch-or-authentication';
	return undefined;
}

async function tryLoadPlanningScope(
	projectId: string,
	repository: string,
	taskId: string,
	failureKind: AgentFailureKind | undefined,
): Promise<ProposedScope | undefined> {
	if (failureKind !== 'stalled') return undefined;
	try {
		return await getLatestCompletedPlanningScope(projectId, repository, taskId);
	} catch (err) {
		logger.debug('Failed to load Planning scope for terminal stall diagnosis', {
			projectId,
			repository,
			taskId,
			error: describeError(err),
		});
		return undefined;
	}
}

/**
 * Record this attempt's machine on the run when its failure is one the next
 * attempt's gate should steer away from: a commit it could not obtain (issue #1018)
 * or a transport it lost (issue #1075). Recorded *before* the deferral settles — the
 * write is sticky across the settle's own recovery rewrite, so the order is not
 * load-bearing, only the fact that it happens at all. Best-effort: a machine SWARM
 * merely fails to steer away from is exactly the old behaviour, and must not cost the
 * run its retry.
 */
async function tryRecordPassedOverWorker(
	failureKind: AgentFailureKind | undefined,
	runId: string | undefined,
): Promise<void> {
	if (!runId) return;
	const record =
		failureKind === 'commit-unavailable'
			? recordRunCommitUnavailableWorker
			: failureKind === 'transport-lost'
				? recordRunTransportLostWorker
				: undefined;
	if (!record) return;
	try {
		await record(runId);
	} catch (recordErr) {
		logger.warn('Failed to record the worker this run should pass over next time', {
			runId,
			failureKind,
			error: describeError(recordErr),
		});
	}
}

/** The failure kind a phase failure is diagnosed and steered by, when it has one. */
function phaseFailureKindOf(err: unknown): AgentFailureKind | undefined {
	if (err instanceof AgentRunError) return err.failure.kind;
	if (err instanceof BlockedRecoveryError) return 'blocked-recovery';
	if (err instanceof CommitUnavailableError) return 'commit-unavailable';
	if (isProviderUnavailableFailure(err)) return 'provider-unavailable';
	return undefined;
}

/**
 * Whether an agent run's own failure is a transient one the run defers on. An `auth`
 * failure is one since issue #1502, through the automatic-retry registry below rather
 * than this list: it spends its own small budget, never the shared rate-limit one, and
 * its retry waits for the login in the dispatch gate (`cli-logged-out`), token-free,
 * rather than on a timer. Once that budget is spent it fails terminally with its
 * `(authentication failed)` headline, as it did before.
 */
function isDeferrableAgentRunError(err: AgentRunError): boolean {
	const { kind } = err.failure;
	return (
		kind === 'rate-limit' ||
		kind === 'capacity' ||
		kind === 'aborted' ||
		kind === 'stalled' ||
		// A commit this machine could not obtain (issue #1018) — the rebuilt federated
		// twin of the `CommitUnavailableError` branch in {@link deferrableFailureOf},
		// since a worker reports it as a classified deferral rather than as the error
		// object.
		kind === 'commit-unavailable' ||
		// A provider outage a federated worker classified (issue #1274) — the rebuilt
		// twin of the `isProviderUnavailableFailure` branch there.
		kind === 'provider-unavailable' ||
		// A worktree lease a federated worker found still held by the run's *own* other
		// owner on its host after waiting for it (issue #1421, `OwnRunLeaseHeldError`) —
		// never a protected checkout, which stays a terminal `BlockedRecoveryError`.
		kind === 'worktree-exists' ||
		// A failure type that used to be terminal and is now retried automatically after
		// its own delay (issue #1075) — a lost worker transport, and a logged-out agent
		// CLI (issue #1502). `deferAgentRunError` applies its own bound.
		automaticRetryPolicyFor(kind) !== undefined ||
		// A timeout resumes only when the run was genuinely interrupted: it carries an
		// agent result whose exit was non-zero/null (the phase threw and preserved its
		// worktree). A run that trapped SIGTERM and still exited 0 (issue #165's
		// clean-exit case) already finished and cleaned up its worktree, so it stays a
		// terminal failure rather than deferring onto a checkout that's gone — unless the
		// CLI itself is what ended the turn (issue #1000). That run *is* genuinely
		// interrupted and its checkout was preserved, but it exits 0 by construction, so
		// the exit-code proxy alone would misfile it as #165's clean-exit case and
		// discard a bounded transient failure terminally.
		(kind === 'timeout' &&
			(err.failure.cliSelfTimeout !== undefined ||
				(err.agent !== undefined && err.agent.exitCode !== 0)))
	);
}

/**
 * The deferrable failure a phase failure defers as, or `undefined` for one that is
 * terminal. A usage/session-limit hit or a worker-shutdown abort is
 * transient/recoverable: rather than failing the job, it is deferred and re-enqueued
 * once it is safe to retry, capped so a persistent limit cannot loop forever. A
 * worktree collision is deliberately NOT deferrable (issue #367): provisioning already
 * reclaimed the checkout if it was safe, so a surviving collision is a protected
 * checkout raised as a terminal `BlockedRecoveryError` — re-deferring it would just
 * loop on the same protected worktree. The one collision that does defer is a lease
 * still held by the run's own other owner on a federated worker (issue #1421), which
 * reaches here already rebuilt as a `worktree-exists` {@link AgentRunError}.
 */
function deferrableFailureOf(err: unknown): DeferrableFailure | undefined {
	if (err instanceof AgentRunError) {
		return isDeferrableAgentRunError(err) ? err.failure : undefined;
	}
	if (err instanceof DeliveryDeferredError) return { kind: 'delivery' };
	// A phase whose checkout must be detached at a commit this worker does not have
	// (issue #1018). Deferrable — unlike the worktree collision — because it is a
	// statement about *this machine*, not about the run: the commit is on the remote and
	// another enrolled worker can serve it, so the retry has somewhere better to go. The
	// gate is what sends it there; this is only what keeps the run alive long enough to
	// be sent.
	if (err instanceof CommitUnavailableError) return { kind: 'commit-unavailable' };
	// An SCM/PM provider's server error from any call the phase made, not only from its
	// delivery (issue #1274): the provider's own passing trouble, retried on the ordinary
	// floor and budget. A 4xx refusal is not one, and stays terminal.
	if (isProviderUnavailableFailure(err)) return { kind: 'provider-unavailable' };
	return undefined;
}

/**
 * The error a run that is about to settle terminally stopped with: the raw `error`,
 * unless something more specific ended it — an exhausted Tier 2 continuation budget
 * (issue #1256), a provider that stayed unavailable through the whole retry budget
 * (issue #1274), or a pinned wait for a machine that lost its transport whose window
 * has passed (issue #1141), whose gate text — which still says "waiting" — is replaced
 * by the hand-off to the operator.
 */
function stoppedErrorFor(
	err: unknown,
	job: SwarmJob,
	error: string,
	deferrable: DeferrableFailure | undefined,
	budgetExhausted: Extract<CheckpointFallback, { kind: 'exhausted' }> | undefined,
): string {
	if (budgetExhausted) return `${error} — ${continuationExhaustedReason(budgetExhausted)}`;
	if (deferrable?.kind === 'provider-unavailable')
		return providerUnavailableExhaustedError(err, job);
	return lostPreservedWorkerExpiredError(err, job) ?? error;
}

/**
 * The terminal error of a run whose provider stayed unavailable through every
 * deferred retry it was allowed (issue #1274): the provider's own error, and that the
 * budget — the shared `MAX_RATE_LIMIT_RETRIES` bound — was spent, with the count.
 */
function providerUnavailableExhaustedError(err: unknown, job: SwarmJob): string {
	const retries = job.rateLimitRetryAttempt ?? 0;
	return `${describeProviderUnavailable(err)} — the provider stayed unavailable through ${retries} deferred ${
		retries === 1 ? 'retry' : 'retries'
	}; retry budget spent`;
}

async function handlePhaseFailure(
	err: unknown,
	job: SwarmJob,
	trigger: TriggerResult,
	project: ProjectConfig,
	runId: string | undefined,
	dispatchId: string,
): Promise<JobOutcome> {
	// Delivery errors deliberately wrap a resumable checkpoint around the
	// underlying push/hook/API failure. Preserve that cause chain in the run row,
	// dashboard, and logs instead of reducing every incident to the opaque
	// "delivery deferred" wrapper.
	const error = describeError(err);

	// A control-plane transport settle raised by a worker's `cancelled` result
	// (issue #407): the worker is what observed the cancellation — since issue #549
	// it learns of one from a pushed `task-cancel` frame — so its report is
	// authoritative and this branch does not depend on the
	// `isRunCancellationRequested` check below finding the marker. Route it through
	// the same terminal, user-initiated failure as the in-process cancellation
	// (never a deferral, which would re-run the killed phase). Placed first so it
	// wins before any deferrable-failure classification.
	if (err instanceof RunTerminatedError) {
		logger.info(`Phase cancelled after cancellation request - ${phaseLabel(trigger.phase)}`, {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			runId,
		});
		return {
			status: 'phase-failed',
			phase: trigger.phase,
			taskId: trigger.taskId,
			error: error || RUN_CANCELLED_MESSAGE,
			failureDiagnosis: diagnoseFailure({ knownCondition: 'user-terminated' }),
			cancelled: true,
		};
	}

	// No recovery quota discovery here (issue #553): a launch/authentication failure
	// describes the *worker's* PATH and logins, and this module now runs only on the
	// control plane, which probing would record a bogus "unavailable" for. Since issue
	// #823 no process on the control plane probes at all — a `cli_quotas` row belongs
	// to a worker, so only the worker that owns a host's CLIs can report one.

	// A user asked to terminate this run (issue #166): its abort must settle as a
	// terminal, user-initiated failure — never a deferral, which would re-enqueue
	// the very run the user just killed. Checked before the deferrable-abort branch
	// below, since a user-termination abort is classified `aborted` and would
	// otherwise be deferred. The captured agent output is still persisted by
	// `finalizeFailedRun` (logs preserved); we only skip the board "failed" comment,
	// as an intentional stop isn't a stall a human needs to investigate.
	if (runId && (await isRunCancellationRequested(runId))) {
		logger.info(`Phase cancelled after cancellation request - ${phaseLabel(trigger.phase)}`, {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			runId,
		});
		return {
			status: 'phase-failed',
			phase: trigger.phase,
			taskId: trigger.taskId,
			error: RUN_CANCELLED_MESSAGE,
			failureDiagnosis: diagnoseFailure({ knownCondition: 'user-terminated' }),
			cancelled: true,
		};
	}

	// A dependency block (issue #330) is neither a failure nor a rate-limit: the
	// work item is `blocked by` an unfinished prerequisite. Defer as a token-free
	// `dependency` wait on its own budget while the budget lasts; once exhausted, fall
	// through to the terminal path below, which posts this "must be done first"
	// message on the item. Placed after the cancellation check so a user can still
	// cancel a run that is merely waiting on a dependency.
	if (err instanceof DependencyBlockedError) {
		const deferred = deferDependencyBlock(err, job, trigger, project.id, error, runId);
		if (deferred) return deferred;
	}

	// The federated dispatch gate refused this attempt (issue #339): no eligible
	// worker may take the phase. Like a dependency block this is a wait, not a
	// failure — nothing ran, nothing was provisioned — so defer on its own budget
	// and, once exhausted, fall through to the terminal path below, which posts
	// the actionable reason (grant consent, approve the enrollment, enroll a
	// worker that can run the configured CLI) on the item.
	if (err instanceof WorkerIneligibleError) {
		const deferred = await deferWorkerIneligible(
			err,
			job,
			trigger,
			project,
			error,
			runId,
			dispatchId,
		);
		if (deferred) return deferred;
	}

	const failureKind = phaseFailureKindOf(err);

	// A machine that could not obtain the run's commit (issue #1018), or lost its
	// transport under it (issue #1075), is recorded so the next attempt's gate can
	// prefer another one.
	await tryRecordPassedOverWorker(failureKind, runId);

	const deferrable = deferrableFailureOf(err);
	const isDeferrable = deferrable !== undefined;
	// Tier 2's decision (issue #503) is resolved once and used twice: by the deferral,
	// which turns it into a `checkpointed` settle, and by the terminal path below, which
	// reports an exhausted continuation budget as the reason the run stopped for good.
	const checkpointFallback = isDeferrable
		? await resolveCheckpointFallback(err, job, trigger, project, runId)
		: undefined;
	if (checkpointFallback?.kind === 'release') {
		await tryReleaseCheckpointFallbackCheckout(project, trigger.taskId, runId);
	}
	if (deferrable) {
		const deferred = deferAgentRunError(
			deferrable,
			job,
			trigger,
			project.id,
			// Named as the provider's outage, so the Queue and the run row do not read as
			// SWARM's own fault (a relayed control-plane `internal error`, say).
			deferrable.kind === 'provider-unavailable' ? describeProviderUnavailable(err) : error,
			runId,
			err instanceof AgentRunError ? err.agent : undefined,
			checkpointFallback,
		);
		if (deferred) return deferred;
	}

	// A stop that Tier 2 would have continued from, had the run not stalled or reached its
	// ceiling (issue #1256). Say which limit ended it in the run's own `error`, not only in
	// the diagnosis, so the reason survives wherever the raw message is shown.
	const budgetExhausted = checkpointFallback?.kind === 'exhausted' ? checkpointFallback : undefined;
	const stoppedError = stoppedErrorFor(err, job, error, deferrable, budgetExhausted);
	// A run holding preserved work gets one automatic retry after a cool-down before it
	// is handed to the operator (issue #1257); once it has had it, its error says so.
	const preservedWorkRetry = await deferPreservedWorkRetry(
		err,
		job,
		trigger,
		project,
		stoppedError,
		runId,
		{ isDeferrable, checkpointFallback },
	);
	if (preservedWorkRetry) return preservedWorkRetry;
	const terminalError = `${stoppedError}${automaticRetryNote(job)}`;
	logger.error(`Phase failed - ${phaseLabel(trigger.phase)}`, {
		projectId: project.id,
		phase: trigger.phase,
		taskId: trigger.taskId,
		error: terminalError,
	});
	const planningScope = await tryLoadPlanningScope(
		project.id,
		project.repo,
		trigger.taskId,
		failureKind,
	);
	const failureDiagnosis = diagnoseFailure({
		failureKind,
		agent: err instanceof AgentRunError ? err.agent : undefined,
		planningScope,
		knownCondition: budgetExhausted
			? budgetExhausted.limit === 'no-progress'
				? 'continuation-no-progress'
				: 'continuation-budget-exhausted'
			: knownFailureCondition(failureKind, error),
	});
	// Report the terminal failure on the backing Issue or PR so a human sees why
	// the item stalled. Reached only for non-deferrable failures (the deferral
	// above returns early), so a run that's about to be retried never posts a
	// premature "failed".
	await reportPhaseFailureToBoardOrPr(trigger, project, terminalError, failureDiagnosis);
	// …and tell the operator directly when other work items wait on this one (issue
	// #1257), so a failure at night does not stall its dependents until morning.
	await notifyBlockingFailure({ project, trigger, runId, error: terminalError });
	// The review handler's claim is handed back by the caller's
	// {@link releaseFailedReviewClaim} once this outcome is settled — but only for a
	// run that provably delivered nothing (issue #1019). It is deliberately not done
	// here: the review agent submits its formal review *inside* the run, so this
	// function, which sees only why the run stopped, cannot tell a phase that
	// delivered from one that never got there. That judgement needs the ledger and
	// the phase's own delivery signal, and a wrong answer lets a sibling event for
	// the same PR+SHA post a duplicate review. See review-dispatch-dedup.ts. A
	// cancelled Respond-to-CI hands its claim back in the caller too
	// ({@link releaseCancelledCiFixClaim}, issue #1053).
	return {
		status: 'phase-failed',
		phase: trigger.phase,
		taskId: trigger.taskId,
		error: terminalError,
		failureDiagnosis,
		// A lost continuation whose retry budget ran out (issue #1141) — or one a
		// logged-out CLI kept stopping (issue #1502) — is still a continuation of
		// preserved work, so the settle keeps what continues it.
		carriedContinuation:
			isDeferrable && err instanceof AgentRunError
				? carriedContinuationFor(err.failure, job)
				: undefined,
		// Tier 2 judged this stop continuable — an exhausted continuation budget, or a
		// `continue` verdict whose retry budget is spent — so the checkout and this
		// phase's checkpoint are still on the attempt's machine (issue #1219). `release`
		// is excluded because that checkout was just released, and `undefined` because
		// no checkpoint of this phase was found (or the stop was not deferrable at all).
		preservesCheckpoint:
			checkpointFallback?.kind === 'exhausted' ||
			checkpointFallback?.kind === 'continue' ||
			undefined,
	};
}

/**
 * Where this dispatch's preserved checkout is — a **tri-state** (issue #954),
 * because "there is nothing to pin" and "this is a continuation and no machine
 * was recorded for it" are different answers and only the first may route
 * unpinned.
 */
interface PreservedWorkerPin {
	/**
	 * The machine that holds the checkout, when the run records one.
	 * `lostTransportWaitEndsAt` is set when that machine lost its transport under the
	 * attempt this dispatch re-attempts (issue #1141), and is when the — then bounded
	 * — wait for it ends; see `lostTransportPreservedWaitEndsAt`.
	 */
	worker?: { id: string; name?: string; lostTransportWaitEndsAt?: Date };
	/**
	 * This dispatch continues a preserved checkout, the run records no machine for
	 * it, and an earlier attempt nevertheless bound one — so the checkout exists on
	 * a machine nothing here can name. The gate refuses such a dispatch rather than
	 * handing it to an arbitrary worker (`./eligibility-gate.ts`).
	 */
	machineUnknown: boolean;
}

/**
 * The machine this dispatch must run on because it holds the run's preserved
 * checkout (issue #567), or the verdict that this continuation's machine cannot
 * be determined at all (issue #954).
 *
 * Two conditions, both required for a pin: the payload means to adopt a preserved
 * checkout ({@link jobContinuesPreservedCheckout}), and the run row records where
 * that checkout is (`recovery.preservedWorkerId`).
 *
 * **The "no recorded machine routes unpinned" carve-out is narrowed, not gone**
 * (issue #954). It was written blanket, for rows predating #567, and in that shape
 * it did precisely what the unreadable-row branch below calls the defect: a
 * continuation whose machine nobody recorded was handed to whichever worker was
 * free, where it found nothing to adopt and silently redid the work. What survives
 * is the half that is genuinely safe — a run whose `worker_id` is `NULL` never
 * bound a machine, so there is no machine that *could* have been recorded and
 * nothing to have lost. A run whose last attempt did bind one, and yet records no
 * pin, is a continuation nobody can place: `machineUnknown`
 * ({@link preservedCheckoutMachineUnknown}, which "Retry now" applies at click time
 * too — issue #1101).
 *
 * That case is deliberately reported rather than thrown. Only the gate knows
 * whether the project is federated at all, and an unfederated project has no other
 * machine to mis-route to — its continuations must keep running exactly as today,
 * which is what keeping the decision there buys. `runs.worker_id` is likewise not
 * used as a substitute pin: it is the *last bind's* worker, so an already
 * mis-routed continuation would name the wrong machine.
 *
 * **Fails closed on an unreadable run row.** Dispatching a continuation without
 * its pin is the defect itself, so an unreadable row refuses the dispatch rather
 * than routing it unpinned — as the roster read does, and on the same *bounded*
 * `worker-unavailable` budget, because a DB that never comes back must not hold a
 * run in an unbounded wait. The display name is the one part allowed to fail
 * softly: it only shapes the message, and the id is a usable fallback.
 */
async function resolvePreservedWorkerPin(job: SwarmJob): Promise<PreservedWorkerPin> {
	if (!job.runId || !jobContinuesPreservedCheckout(job)) return { machineUnknown: false };
	let run: Awaited<ReturnType<typeof getRunByIdFromDb>>;
	try {
		run = await getRunByIdFromDb(job.runId);
	} catch (err) {
		throw new WorkerIneligibleError(
			'worker-unavailable',
			`Could not read run '${job.runId}' to find the machine holding its preserved checkout, and a continuation must not be dispatched without it: ${describeError(err)}`,
		);
	}
	const workerId = run?.recovery?.preservedWorkerId;
	if (!workerId) return { machineUnknown: preservedCheckoutMachineUnknown(run) };
	const lostTransportWaitEndsAt = lostTransportPreservedWaitEndsAt(job, run);
	try {
		return {
			worker: {
				id: workerId,
				name: (await getWorker(workerId))?.displayName,
				lostTransportWaitEndsAt,
			},
			machineUnknown: false,
		};
	} catch (err) {
		logger.warn('Preserved-worker pin: name lookup failed; naming the machine by id', {
			runId: job.runId,
			workerId,
			error: describeError(err),
		});
		return { worker: { id: workerId, lostTransportWaitEndsAt }, machineUnknown: false };
	}
}

/**
 * The machines this run's next attempt should pass over: those it has already
 * failed to obtain its commit on (issue #1018), and those whose transport was lost
 * under it (issue #1075).
 *
 * Read separately from {@link resolvePreservedWorkerPin}'s run read, and on the
 * opposite failure policy: that one fails **closed**, because dispatching a
 * continuation without its pin is itself the defect, while this one fails **open** —
 * an unreadable list only costs the retry the preference it would have had, which is
 * exactly today's behaviour, and refusing a dispatch over it would be a worse outcome
 * than the defect it steers around.
 */
async function resolvePassedOverWorkers(job: SwarmJob): Promise<string[]> {
	if (!job.runId) return [];
	try {
		return await listRunPassedOverWorkerIds(job.runId);
	} catch (err) {
		logger.warn('Could not read which workers this run should pass over (continuing)', {
			runId: job.runId,
			error: describeError(err),
		});
		return [];
	}
}

/**
 * Run the federated eligibility gate for this dispatch (issue #339) and return
 * the selected target, or `undefined` when the project is not federated (no
 * enrolled workers — the local worker runs it, exactly as before).
 *
 * **The deployment's authentication policy is not an input here** (issue #552).
 * Single-user mode used to short-circuit to that same `undefined` result before
 * the roster was read, which made `SWARM_SINGLE_USER_MODE` mean two unrelated
 * things and left a single-user install unable to run in `transport` mode at all
 * (the control plane has no local executor, so the bypass produced a dispatch
 * that stayed durably pending forever). It is now what its name says — the API's
 * authentication policy (`../lib/env.ts`, `../api/server.ts`) — and worker
 * selection has one rule for every deployment: a single-user install registers
 * and enrolls its one local worker exactly as anyone else does
 * (`docs/onboarding-worker.md`).
 *
 * Throws {@link WorkerIneligibleError} when no eligible worker may take the
 * phase: `handlePhaseFailure` turns that into a bounded, token-free
 * `worker-eligibility` deferral, and finally into an actionable board comment.
 * A failure to *read* the roster defers the same way rather than dispatching
 * unchecked — sharing consent is a hard prerequisite (ADR-001), so an unknown
 * answer must never be treated as permission.
 */
async function gateDispatch(
	project: ProjectConfig,
	trigger: TriggerResult,
	job: SwarmJob,
	implementationUnplanned: boolean,
	dispatchId: string,
	gateOptions?: DispatchGateOptions,
): Promise<DispatchSelection | undefined> {
	const phaseConfig = phaseAgentConfig(project, trigger.phase, implementationUnplanned);
	// PR-driven phases carry no board item, so they take the unassigned path.
	const workItem = 'workItem' in trigger ? trigger.workItem : undefined;
	const preservedPin = await resolvePreservedWorkerPin(job);
	let decision: GateDecision;
	try {
		decision = await evaluateDispatchEligibility(
			{
				projectId: project.id,
				// The task's own repository (issue #714), so a machine whose one checkout is
				// a different one is skipped here instead of being selected, claimed, and
				// then refusing the assignment terminally (issue #688). `project` was scoped
				// to the job's repository at the top of `processDispatch` (issue #684 phase
				// 2), so this is already that repository rather than the default entry — no
				// new read.
				repository: project.repo,
				// Names this dispatch inside the project's runnable set, so pool-aware
				// selection can hand it its own share of the pool (issue #533).
				dispatchId,
				targets: resolveTargetPolicy(phaseConfig, job).targets,
				phaseDefaultCli: PHASE_DEFAULT_CLI[trigger.phase],
				// Gates on the worker's declared phase repertoire too, so a phase a
				// candidate's daemon cannot run never selects it (issue #467).
				phase: trigger.phase,
				workItem,
				// Only an item that actually names an assignee needs the provider (for
				// its `type`, to resolve the identity link) — an unassigned item takes
				// the unassigned path without one being constructed.
				pm: workItem?.assignees.length ? requireProjectPMProvider(project) : undefined,
				// Planning joins the affinity-gated phases when the project requires an
				// assignee (issue #1165).
				requireAssignee: resolveRequireAssignee(project.pipeline),
				// Prefer the least recently dispatched eligible worker over the configured
				// order when the project opts in (issue #1416).
				shuffleWorkers: resolveShuffleWorkers(project.pipeline),
				// The machine holding this continuation's preserved checkout, when there
				// is one (issue #567) — the hardest narrowing the gate applies — and, when
				// it lost its transport under this run, when the wait for it ends (#1141).
				preservedWorker: preservedPin.worker,
				// …and the case where there is a checkout to continue but no machine
				// recorded for it (issue #954). The gate refuses that rather than routing
				// it, but only once it knows the project is federated at all.
				preservedWorkerUnknown: preservedPin.machineUnknown,
				// The machines that already failed to obtain this run's commit (issue
				// #1018) or lost their transport under it (issue #1075) — the softest
				// narrowing the gate applies, and the one that stops a deterministic
				// roster walk from sending every retry back to the machine that failed it.
				passedOverWorkerIds: await resolvePassedOverWorkers(job),
			},
			{
				...gateOptions,
				// Read only when the gate finds more than one eligible worker, and never
				// allowed to block the dispatch: a failed read answers `undefined`, which
				// keeps today's first-eligible pick (issue #533). Resolved after the spread
				// rather than before it so a caller that carries the key at all — including
				// one built from a partial where it is present-but-`undefined` — cannot
				// silently switch pool scheduling off. A caller supplying a real loader
				// still wins, which is how tests substitute one.
				loadPoolDemands:
					gateOptions?.loadPoolDemands ?? (() => loadRunnableDispatchDemands(project)),
			},
		);
	} catch (err) {
		throw new WorkerIneligibleError(
			'worker-unavailable',
			`Could not read this project's worker roster to confirm dispatch eligibility: ${describeError(err)}`,
		);
	}
	if (decision.status === 'unfederated') return undefined;
	if (decision.status === 'ineligible') {
		const pinned = preservedPin.worker;
		const waitEndsAt = pinned?.lostTransportWaitEndsAt;
		throw new WorkerIneligibleError(decision.reason, decision.message, {
			lostTransport:
				decision.reason === 'preserved-worker-unavailable' && pinned && waitEndsAt
					? { worker: pinned.name ?? pinned.id, waitEndsAt }
					: undefined,
		});
	}
	const { selection } = decision;
	logger.info('Routed the phase to an eligible worker', {
		projectId: project.id,
		phase: trigger.phase,
		taskId: trigger.taskId,
		workerId: selection.workerId,
		worker: selection.workerName,
		assignedUserId: selection.assignedUserId,
		cli: selection.cli,
		model: selection.target.model,
		targetIndex: selection.targetIndex,
		unavailable: selection.skippedClis,
		pinnedToPreservedWorker: selection.pinnedToPreservedWorker,
		shuffleWorkers: resolveShuffleWorkers(project.pipeline),
	});
	return selection;
}

/**
 * Convert the gate's read-side selection into a fenced, atomic execution claim.
 * The claim re-checks the session, enrollment, consent, CLI, and capacity under
 * one worker-session row lock, closing the observation-to-execution race.
 */
async function bindSelectedWorker(
	dispatch: DispatchRow,
	selection: DispatchSelection,
	executionIdentity: WorkerExecutionIdentity | undefined,
): Promise<void> {
	// A dispatch pinned to the machine holding its preserved checkout (issue #567)
	// reports every "that worker isn't taking it" outcome as the pin's own verdict, so
	// a claim lost between selection and bind keeps the unbounded wait instead of
	// falling back onto a budget that would eventually fail the run.
	const unavailableReason: DispatchIneligibilityReason = selection.pinnedToPreservedWorker
		? 'preserved-worker-unavailable'
		: selection.assignedUserId
			? 'assignee-worker-unavailable'
			: 'worker-unavailable';
	if (!executionIdentity) {
		throw new WorkerIneligibleError(
			unavailableReason,
			`Worker '${selection.workerName}' was selected, but this process has no authenticated SWARM_WORKER_CREDENTIAL and may not execute that worker's dispatch. Waiting for the selected worker host.`,
		);
	}
	const claim = await claimWorkerForDispatch({
		dispatchId: dispatch.id,
		dispatchLeaseOwner: DISPATCH_LEASE_OWNER,
		projectId: dispatch.projectId,
		selectedWorkerId: selection.workerId,
		executionWorkerId: executionIdentity.workerId,
		workerSessionId: executionIdentity.sessionId,
		workerFencingToken: executionIdentity.fencingToken,
		cli: selection.cli,
		heartbeatTtlMs: executionIdentity.heartbeatTtlMs,
		// Resuming a preserved checkout on its own machine is not a new task, so it
		// does not advance the "Shuffle workers" rotation (issue #1416).
		countsAsRotationTurn: !selection.pinnedToPreservedWorker,
	});
	if (claim.claimed) return;

	switch (claim.reason) {
		case 'wrong-worker-host':
			throw new WorkerIneligibleError(
				unavailableReason,
				`Worker '${selection.workerName}' was selected, but this queue job was claimed by a different authenticated worker host. Waiting for the selected worker host; cross-worker execution is forbidden.`,
			);
		case 'worker-unavailable':
			throw new WorkerIneligibleError(
				unavailableReason,
				`Worker '${selection.workerName}' lost its live session or available capacity before execution could be claimed. Waiting and re-checking eligibility.`,
			);
		case 'missing-enrollment':
		case 'missing-consent':
		// A drain (issue #919) belongs with the three structural refusals rather than
		// with the availability ones: the message below already reads correctly, and
		// the reason it carries is what records the deferral as `worker-authorization`.
		case 'worker-draining':
		case 'missing-cli-capability':
			throw new WorkerIneligibleError(
				claim.reason,
				`Worker '${selection.workerName}' became ineligible (${claim.reason}) before execution could be claimed. Re-checking the project worker roster before retry.`,
			);
		case 'not-claimable':
			throw new WorkerIneligibleError(
				unavailableReason,
				'The durable dispatch changed state before its selected-worker claim could be persisted. Re-checking before retry.',
			);
	}
}

/**
 * Hand back what *this dispatch's own trigger* already claimed, for a delivery
 * that re-evaluated to `no-trigger` (issue #856). A Review takes two claims in
 * the router before any run row exists — the PR+SHA dedup claim
 * (`src/triggers/handlers/review.ts`) and a durable `pending` review-verdict
 * reservation — and every other hand-back path is worker-side and keyed on
 * `job.runId`. A dispatch deferred for worker capacity has no run, so it fell
 * outside all of them: the reservation leaked, and because
 * `reserveReviewVerdict` permits exactly one `pending` slot per pull request,
 * every later Review of that PR — at any head — answered `blocked` and the PR
 * was silently unreviewable for the rest of its life (live on `rover#116`).
 * Hence: **not conditional on `job.runId`**.
 *
 * Since issue #857 the reservation also expires with the dispatch that took it,
 * so a hand-back missed here is a delay rather than a permanent block — this
 * path is the prompt release, not the only one.
 *
 * **The gate is the dispatch's own recorded phase, not the event.** An
 * unconditional hand-back keyed on repo + PR + head would be unsafe: a sibling
 * `checks completed` event for a PR whose Review is *in flight* is dropped by
 * the dedup claim, resolves nothing, and settles here with no runId and a null
 * `phase`. Handing back on its behalf would release the live Review's claim and
 * abandon its `pending` row, after which a third sibling event reserves a fresh
 * slot and a second Review runs on the same head, while the first Review's
 * `markReviewVerdictSubmitted` lands on that new slot instead. `dispatch.phase`
 * is written by `recordDispatchResolution` from the very evaluation that took
 * the claims, and re-written by `markDispatchRunning`; the waits leave it alone,
 * so it survives a defer with or without a run row.
 *
 * That gate is necessary but not sufficient, which is why the call site also
 * skips this entirely for a `dispatch-claim-held` decline (issue #1019). A
 * *continuation* — an operator's "Retry now", a "Reset & restart" — carries the
 * retried run's phase on its dispatch row from the moment it is created, so it
 * passes the gate above while having claimed nothing itself. The handler's own
 * decline is the only signal that says so.
 *
 * Only Review reserves a ledger slot; Respond-to-CI shares the same PR+SHA
 * dedup slot and never takes one. Any other phase — or a null `phase` — took
 * neither and is left strictly alone: a Respond-to-review or Resolve-conflicts
 * continuation releasing a review dedup key it never claimed is the mirror image
 * of this issue's own bug.
 *
 * The issue-#815 exception is expressed by the *call site*, not here: this runs
 * only on the branch where the ledger does **not** already record a submitted
 * verdict for the run, since a formal review that was posted must keep both its
 * claim and its slot or a sibling event would post a duplicate.
 */
async function handBackNoTriggerClaims(
	job: SwarmJob,
	project: ProjectConfig,
	dispatch: DispatchRow,
): Promise<void> {
	if (job.type !== 'scm') return;
	const prNumber = job.event.workItemId;
	const headSha = job.event.headSha;
	if (!prNumber || !headSha) return;
	if (dispatch.phase !== 'review' && dispatch.phase !== 'respond-to-ci') return;
	logger.info('No-trigger settle — handing back the claims this dispatch took', {
		projectId: project.id,
		dispatchId: dispatch.id,
		phase: dispatch.phase,
		prNumber,
		headSha,
	});
	await releaseReviewDispatch(buildReviewDispatchKey(project.repo, prNumber, headSha));
	if (dispatch.phase === 'review') {
		await abandonReviewReservation(project, prNumber, headSha);
	}
}

/**
 * Wait out a **live** claim collision instead of failing the run that met it
 * (issue #1019): the continuation's dispatch is re-scheduled on the holder's own
 * remaining lease and its run settles `deferred`, carrying the collision sentence.
 *
 * This is the half of #1019 the claim hand-back cannot cover. The hand-back frees
 * the slot a *failed* Review left behind, so the ordinary retry now finds it free;
 * what remains is the retry that meets a claim genuinely in flight — and that run
 * was never a terminal failure. Nothing about the phase, the pull request or the
 * board is wrong: another dispatch is doing the very work this one was asked to
 * do, and it will either deliver a verdict (the retry then settles `completed`
 * off the ledger — issue #815's path) or fail and hand the slot back (the retry
 * then dispatches normally). Both are reached by waiting; neither is reached by
 * recording a second terminal Review failure and asking the operator to click
 * again.
 *
 * Shaped exactly like the other two token-free waits (the dependency gate, the
 * eligibility gate): no worktree and no agent were involved — the decline happened
 * in the trigger registry — so re-checking costs nothing but a row, it spends its
 * own budget ({@link MAX_DISPATCH_CLAIM_RECHECKS}), and the budget's exhaustion
 * still reports the collision rather than reverting to the disposition wording.
 *
 * Returns `undefined` when the wait cannot be taken — no run to defer, the budget
 * spent, or the dispatch no longer claimed — and the caller settles terminally as
 * before. **Claims are deliberately untouched throughout**: this dispatch took
 * none, and the one it collided with belongs to a live holder.
 */
async function deferHeldDispatchClaim(
	job: SwarmJob,
	project: ProjectConfig,
	dispatch: DispatchRow,
	decline: TriggerDecline,
): Promise<JobOutcome | undefined> {
	if (!job.runId) return undefined;
	const attempt = job.dispatchClaimRecheckAttempt ?? 0;
	if (attempt >= MAX_DISPATCH_CLAIM_RECHECKS) {
		logger.warn('Review dispatch claim still held after its re-check budget — failing the run', {
			projectId: project.id,
			dispatchId: dispatch.id,
			runId: job.runId,
			attempt,
			reason: decline.reason,
		});
		return undefined;
	}
	const delayMs =
		decline.retryAfterSec === undefined
			? DISPATCH_CLAIM_RECHECK_FALLBACK_MS
			: Math.min(decline.retryAfterSec * 1000 + 1000, MAX_DISPATCH_CLAIM_RECHECK_MS);
	const next: SwarmJob = { ...job, dispatchClaimRecheckAttempt: attempt + 1 };
	logger.info('Dispatch deferred — another dispatch holds this review slot', {
		projectId: project.id,
		dispatchId: dispatch.id,
		runId: job.runId,
		attempt,
		retryDelayMs: delayMs,
		reason: decline.reason,
	});
	// Durable intent first, run row second — the ordering every other deferral
	// uses (`deferBeforeRun`): a crash between them leaves a retry that still fires.
	await persistRetryPayloadOnRun(job.runId, next);
	const updated = await scheduleDispatchRetry(dispatch.id, {
		jobPayload: next,
		availableAt: new Date(Date.now() + delayMs),
		// Its own reason (issue #1087), like the two other token-free re-checks: this
		// waits on an external condition — the holder's lease — and spends no attempt
		// of any failure budget. Not `recheck`, which reads as a wait on CI.
		waitReason: 'review-claim',
		attempt: attempt + 1,
		lastError: decline.reason,
		runId: job.runId,
	});
	if (!updated) {
		logger.debug('Dispatch no longer claimed — not deferring the claim collision (cancelled?)', {
			dispatchId: dispatch.id,
			runId: job.runId,
		});
		return undefined;
	}
	await finalizeRun(job.runId, {
		status: 'deferred',
		error: decline.reason,
		nextRetryAt: new Date(Date.now() + delayMs),
	});
	try {
		await publishDispatchWakeUp(updated);
	} catch (err) {
		logger.warn('Failed to publish a claim-collision re-check (reconciler will repair)', {
			dispatchId: dispatch.id,
			error: describeError(err),
		});
	}
	return { status: 'no-trigger', heldClaimRetryScheduled: true };
}

/**
 * Settle a no-trigger delivery whose work was **not** already done — the ordinary
 * case: the disposition changed, the phase was disabled, the card moved. The run a
 * continuation carries is finalized `failed` and whatever this dispatch's own
 * trigger claimed is handed back.
 *
 * Split out of {@link settleNoTriggerDelivery} so that function stays within the
 * complexity budget (the file already splits helpers this way), and returns an
 * outcome only for the one delivery that is *not* settled at all: a collision with
 * a claim genuinely held, which is deferred instead ({@link deferHeldDispatchClaim}).
 * A handler that deferred to its own scheduled recheck (issue #1049) settles its
 * dispatch as usual, but leaves the carried run `deferred` rather than `failed`.
 */
async function settleUnmatchedNoTriggerDelivery(
	job: SwarmJob,
	project: ProjectConfig,
	dispatch: DispatchRow,
	decline: TriggerDecline | undefined,
): Promise<JobOutcome | undefined> {
	// A collision with a *live* claim is a wait, not a verdict on this run (issue
	// #1019): the holder is doing this run's work, so the continuation is
	// re-scheduled on the holder's lease and settles `deferred` instead of
	// terminally `failed`. Reached only once the caller's already-completed read has
	// declined it, deliberately: a redelivery whose verdict the ledger records has
	// *finished*, and recording that outcome beats waiting for a slot it no longer
	// needs. Falls through to the terminal settle below when the wait cannot be
	// taken — no run row, budget spent, dispatch gone — which still reports the
	// collision rather than the disposition wording.
	if (decline?.kind === 'dispatch-claim-held') {
		const deferred = await deferHeldDispatchClaim(job, project, dispatch, decline);
		if (deferred) return deferred;
	}
	// A handler that deferred to a recheck it has *already scheduled* is waiting,
	// not declining (issue #1049): a retried Review whose head has no final check
	// state yet. The recheck is its own coalesced dispatch and re-adopts this run
	// once it dispatches (the latest `deferred` row for the task,
	// `tryReuseLatestRun`), so the run is settled `deferred` with what it waits for
	// rather than terminally `failed` — which the recheck then flipped straight back
	// to `running`. This dispatch still completes: the wait belongs to the recheck.
	// The hand-back below is left exactly as it was, because a continuation that
	// re-evaluated here may still hold a claim from an earlier evaluation
	// (`continuationDispatchClaimed`), and the recheck needs that slot free.
	if (decline?.kind === 'recheck-scheduled' && job.runId) {
		await finalizeRun(job.runId, {
			status: 'deferred',
			error: decline.reason,
			nextRetryAt:
				decline.retryAfterSec === undefined
					? null
					: new Date(Date.now() + decline.retryAfterSec * 1000),
		});
		await handBackNoTriggerClaims(job, project, dispatch);
		return undefined;
	}
	if (job.runId) {
		// A handler that named its own reason is reported verbatim (issues #1019,
		// #1248). The generic wording below is a *guess* at the cause — it names the
		// board and the phase's disposition — and a dispatch dropped because SWARM's
		// own PR+SHA lock is held, or because the pull request's head branch is no
		// longer recognised, sends the operator to investigate the wrong system.
		const error =
			decline?.reason ??
			'The pending continuation re-evaluated to no-trigger (e.g. disposition changed or was disabled)';
		// Only a continuation reaches here — Retry now, a reset, a deferred retry — so
		// this is never noise from a fresh delivery that matched nothing.
		logger.info('No-trigger continuation — settling its run failed', {
			projectId: project.id,
			dispatchId: dispatch.id,
			runId: job.runId,
			declined: decline?.kind ?? null,
			reason: error,
		});
		await finalizeRun(job.runId, { status: 'failed', error });
	}
	// Issue #856: outside the `runId` gate deliberately — the leak this closes is a
	// dispatch deferred for worker capacity, which never got a run row.
	//
	// Skipped outright for a claim collision (issue #1019), and that is the same rule
	// the hand-back already states rather than a new one: it hands back what *this
	// dispatch's own trigger* claimed, and a dispatch declined because another one
	// holds the slot claimed nothing. The gate below keys on `dispatch.phase`, which a
	// continuation carries from the run it retries (`runs.retryNow`, `resetRun`), so
	// without this a retry that met a live Review's claim would release that Review's
	// slot and abandon its ledger reservation — the very hand-back the fresh-webhook
	// case is spared by having no recorded phase.
	if (decline?.kind !== 'dispatch-claim-held') {
		await handBackNoTriggerClaims(job, project, dispatch);
	}
	return undefined;
}

/**
 * Settle a delivery no trigger claimed. The dispatch normally completes as
 * `no-trigger` — that delivery genuinely matched nothing — but a job carrying a
 * `runId` is a *continuation*, and how its run settles depends on whether the
 * work behind it was ever done. (The one delivery that does **not** settle here
 * is the live claim collision below: it is re-scheduled rather than completed,
 * because nothing about it says the work is over.)
 *
 * **Issue #815.** This branch used to write `failed` unconditionally, conflating
 * two cases it could not tell apart: "the disposition changed and nothing ran"
 * and "this event was redelivered because the work already succeeded". A Review
 * that rate-limited *after* submitting its verdict hits the second: its retry
 * re-evaluates the original `pull-request/opened` event, `reserveDurableReviewSlot`
 * correctly declines a slot already `submitted`, and the run — genuinely approved
 * and mergeable — was recorded as an errored no-op that also never reached the
 * success path's merge automation.
 *
 * **Why only Review reads a completion record** (the per-phase investigation
 * issue #815 asked for, verified against each handler):
 *
 * - **Review** — affected, and fixed here. `reserveDurableReviewSlot`
 *   (`src/triggers/handlers/review.ts`) declines a `reused` + `submitted` slot,
 *   which is a decline caused *by* the run's own success.
 * - **Respond-to-review** — not affected. Every decline in
 *   `src/triggers/handlers/respond-to-review.ts` is derived from the event itself
 *   (phase disabled, the `skipOnMinors` verdict policy, the reviewer-persona gate,
 *   missing coordinates) or from a ledger ordinal the run cannot change
 *   (`stopsAtReviewCap`). A completed run flips none of them, so a redelivery
 *   re-evaluates exactly as the first delivery did.
 * - **Respond-to-CI** — not affected in the "already succeeded" sense. Its declines
 *   are a spent per-PR fix-attempt budget (`claimRespondToCiAttempt`) or a
 *   disposition re-derived from live aggregate check state; a fix that actually
 *   landed produced a *new* head SHA, so what changes the answer is the stale
 *   event's own head, not a completion record. There is no durable "this fix was
 *   delivered" ledger to consult even if we wanted one.
 * - **Resolve-conflicts** — same *class* of bug, deliberately not fixed here.
 *   `src/triggers/handlers/resolve-conflicts.ts` returns `null` once
 *   `candidate.mergeable` is true, so a run that rate-limited after pushing its
 *   resolution is declined on retry and still settles `failed`. Unlike Review it
 *   has no durable record distinguishing "this run resolved it" from "a human
 *   resolved it meanwhile", so a correct fix needs its own ledger rather than a
 *   guess — recorded here as a follow-up rather than built speculatively.
 * - **Planning / Implementation** — not affected. `src/triggers/handlers/pm-status.ts`
 *   already handles exactly this: a continuation carries `resumePmPhase`, which
 *   makes `matches` return `true` unconditionally and exempts the run from both the
 *   `planned`-label gate and the `statusChanged` dedup — the "already done" signals
 *   a completed Planning run writes are deliberately stood down for its own retry.
 *
 * **Issue #1019.** The `failed` branch's wording is a guess at the cause, and for
 * one decline it guessed wrong in the most expensive direction: a dispatch
 * dropped because another one holds the PR+SHA review slot was reported as a
 * disposition that changed, sending the operator to inspect a board that was
 * fine. A handler that knows better now says so ({@link TriggerDecline}), and
 * that note is reported verbatim and keeps this settle from handing back claims
 * the dispatch never took. For the one decline that is a *wait* rather than an
 * outcome — a live claim collision — the run is not settled here at all: see
 * {@link deferHeldDispatchClaim}.
 *
 * **Issue #1049.** The same wrong guess, from the other side: a retried Review
 * whose head had no final check state was declined because the handler had
 * *deferred* — it scheduled its own recheck — and the run was recorded as a
 * changed disposition and terminally `failed`, until that recheck dispatched and
 * flipped the same row back to `running`. A `recheck-scheduled` decline now leaves
 * the run `deferred`, naming what it waits for.
 *
 * **Issue #1248.** The remaining guesses: a retried Review whose pull request's
 * head branch the repository's naming no longer recognised was reported as a
 * changed disposition too, and so was every other ordinary skip. The skip paths a
 * retry can reach in the SCM handlers now note a `skipped` decline naming the
 * cause, which settles exactly as an unnamed one does — the run failed, this
 * dispatch's claims handed back — but reports that cause verbatim, so the
 * generic wording is left for a decline no handler explained.
 */
async function settleNoTriggerDelivery(
	job: SwarmJob,
	project: ProjectConfig,
	dispatch: DispatchRow,
	decline?: TriggerDecline,
): Promise<JobOutcome> {
	const completed = job.runId ? await resolveCompletedNoTriggerOutcome(job, project) : undefined;
	if (job.runId && completed) {
		logger.info('No-trigger redelivery of an already-completed run — recording its outcome', {
			projectId: project.id,
			runId: job.runId,
			prNumber: completed.prNumber,
			headSha: completed.headSha,
			verdict: completed.verdict,
			reviewOrdinal: completed.ordinal,
		});
		await finalizeRun(job.runId, {
			status: 'completed',
			// Cleared explicitly: this settle does not go through `resetRunToRunning`,
			// so omitting them would leave the deferral's rate-limit text and its
			// next-retry time on a row now marked completed.
			error: null,
			nextRetryAt: null,
			reviewVerdict: completed.verdict,
			reviewOrdinal: completed.ordinal,
			reviewAutomationOutcome: completed.automationOutcome,
		});
		// Deliberately nothing is handed back here — neither the claim nor the
		// verdict reservation. The claim's own contract
		// (`src/triggers/review-dispatch-dedup.ts`) forbids handing it back once a
		// review is known to have been submitted, because a sibling event for the
		// same PR+SHA would then post a duplicate; the ledger slot is that submitted
		// verdict's own record and must stay. The TTL reaps the claim instead,
		// exactly as it does for a failed run.
	} else {
		const deferred = await settleUnmatchedNoTriggerDelivery(job, project, dispatch, decline);
		if (deferred) return deferred;
	}
	await tryCompleteDispatch(dispatch.id, 'no-trigger');
	// Ordering matters exactly as on the ordinary Review success path (see the
	// comment at the `phase-succeeded` settle): the merge dispatch is linked to this
	// same run and `uq_dispatches_active_run` permits one non-terminal dispatch per
	// run, so this dispatch has to be completed first. `requestMergeAutomation` is
	// idempotent on `merge:<reviewRunId>`, so a further redelivery — or a run whose
	// first attempt already created the dispatch — does not mint a second.
	if (job.runId && completed?.verdict === 'approve') {
		await requestMergeAutomationForApproval(
			project,
			job.runId,
			completed.taskId,
			completed.prNumber,
			completed.headSha,
		);
	}
	return { status: 'no-trigger' };
}

/**
 * Whether an adopted late result (issue #1076) is the result of the phase and task
 * this dispatch re-resolved to. The frame names both, so a mismatch is never settled
 * as the wrong phase's success.
 */
function adoptedResultMatchesTrigger(
	adopted: NonNullable<SwarmJob['adoptedResult']>,
	trigger: TriggerResult,
): boolean {
	return adopted.result.phase === trigger.phase && adopted.result.taskId === trigger.taskId;
}

export async function processJob(
	job: SwarmJob,
	registry: TriggerRegistry,
	signal: AbortSignal | undefined,
	executionIdentity: WorkerExecutionIdentity | undefined,
	deps: ProcessJobDeps,
): Promise<JobOutcome> {
	// Claim the durable dispatch behind this wake-up before acting on anything
	// (issue #284): a cancelled/completed/superseded dispatch refuses the claim,
	// so no delivery path — redelivery, delayed retry, slot release,
	// reconciliation — can resurrect terminal work. Legacy dispatch-less jobs
	// are adopted into the model here.
	const claim = await claimDispatchForJob(job, DISPATCH_CLAIM_LEASE_MS);
	if (!claim.claimed) {
		logger.info('Dispatch wake-up refused — dropping delivery', {
			projectId: job.projectId,
			dispatchId: job.dispatchId,
			reason: claim.reason,
		});
		return { status: 'dispatch-refused', reason: claim.reason };
	}
	const dispatch = claim.dispatch;
	// One attempt delivered twice (issue #1208): the claim's same-owner re-claim hands a
	// second concurrent wake job the dispatch this process is already executing. Checked
	// and set with nothing awaited in between, and dropped before trigger resolution, so
	// the copy creates no run, takes no Review PR+SHA claim and settles nothing — the
	// surviving attempt keeps the row to complete or retry.
	if (executingDispatchAttempts.get(dispatch.id) === dispatch.wakeSeq) {
		logger.info('Dropping a second delivery of a dispatch attempt already executing here', {
			projectId: job.projectId,
			dispatchId: dispatch.id,
			wakeSeq: dispatch.wakeSeq,
		});
		return { status: 'dispatch-refused', reason: 'redelivered' };
	}
	executingDispatchAttempts.set(dispatch.id, dispatch.wakeSeq);
	try {
		return await processClaimedDispatch(dispatch, job, registry, signal, executionIdentity, deps);
	} finally {
		// A later attempt of the same dispatch may have replaced the entry; leave that one.
		if (executingDispatchAttempts.get(dispatch.id) === dispatch.wakeSeq) {
			executingDispatchAttempts.delete(dispatch.id);
		}
	}
}

/**
 * Log a delivery no trigger dispatched. A recorded decline names why (issue
 * #1430), so it is logged at `info` — the level production runs at — with its
 * kind and reason; a delivery no handler had anything to say about stays at
 * `debug`. The message is the same either way, so log searches keep matching.
 */
function logNoTrigger(fields: Record<string, unknown>, decline: TriggerDecline | undefined): void {
	const message = 'Job matched no trigger — completing as a no-op';
	if (!decline) {
		logger.debug(message, fields);
		return;
	}
	logger.info(message, { ...fields, declineKind: decline.kind, declineReason: decline.reason });
}

/** {@link processJob}'s body once the dispatch is claimed and the attempt is this process's own. */
async function processClaimedDispatch(
	dispatch: DispatchRow,
	job: SwarmJob,
	registry: TriggerRegistry,
	signal: AbortSignal | undefined,
	executionIdentity: WorkerExecutionIdentity | undefined,
	deps: ProcessJobDeps,
): Promise<JobOutcome> {
	deps.onDispatchClaimed?.(dispatch.id);
	try {
		// The dispatch row's stored payload is authoritative — a manual retry's
		// overrides land there, not on the wake-up job.
		job = parseDispatchPayload(dispatch);
	} catch (err) {
		const error = `Dispatch payload failed validation: ${describeError(err)}`;
		await tryFailDispatch(dispatch.id, error);
		logger.error('Dispatch payload failed validation — failing dispatch', {
			dispatchId: dispatch.id,
			error,
		});
		return { status: 'dispatch-refused', reason: 'invalid-payload' };
	}

	// The machine-scoped dispatch kind (issue #972): it names no repository, needs no
	// project config, resolves no trigger and provisions no worktree — it delivers one
	// frame to one machine and settles itself. Branched ahead of the project scoping
	// for that reason; `merge-automation` sits after it because it does merge against
	// a repository.
	if (job.type === 'worker-update') {
		return processWorkerUpdateDispatch(dispatch, job, { push: deps.pushWorkerUpdate });
	}

	// **The seam this whole phase turns on** (issue #684 phase 2): the project is read
	// scoped to the repository *this job* belongs to, not to the project's default
	// entry. Everything downstream of here — the trigger context, every phase, the SCM
	// provider calls, the worktree and branch, the review ledger, the delivery ids, the
	// run row, and the assignment the router pushes to a federated worker — reads
	// `project.repo`/`baseBranch`/`branchPrefix`/`scm` off this one value, so scoping it
	// once here is what makes a second repository routable without touching any of them.
	//
	// A job naming a repository the project no longer owns throws out of the read
	// (`requireProjectRepository`, which names the project and the repositories it does
	// own) rather than falling back to the default: running a phase against the wrong
	// repository would push a branch, open a pull request, and post reviews in a
	// repository nobody asked for. It settles exactly like the unknown-project miss —
	// the dispatch is failed with the reason, so the operator sees it in the queue.
	let project: ProjectConfig;
	try {
		// The producer only enqueues for projects it resolved from Postgres, so a miss
		// here means the project was deleted mid-flight.
		const scoped = await findProjectByIdFromDb(job.projectId, repositoryForJob(job));
		if (!scoped) throw new Error(`Job references unknown project '${job.projectId}'`);
		project = scoped;
	} catch (err) {
		const error = describeError(err);
		await tryFailDispatch(dispatch.id, error);
		throw err;
	}

	// The agent-less dispatch kind (issue #292): a merge-automation dispatch
	// carries no webhook event, resolves no trigger, provisions no worktree, and
	// takes no WIP slot — it settles itself (complete / fail / bounded
	// retry-scheduled) against the claimed dispatch record.
	if (job.type === 'merge-automation') {
		return processMergeAutomationDispatch(dispatch, job, project);
	}

	// A Resolve problem dispatch (issue #1395) names a failed run rather than an
	// event, so no trigger handler resolves it: its inputs are read off that run, and
	// a run that may not be worked on settles the dispatch as a skip, with the reason.
	let trigger: TriggerResult;
	// Where a handler records a decline the operator would read differently from
	// "nothing matched" (issue #1019). Read only on the no-trigger path below, so a
	// note left by a handler the registry then walked past is discarded with it.
	let decline: TriggerDecline | undefined;
	if (job.type === 'resolve-problem') {
		const resolved = await resolveProblemTrigger(job, project);
		if ('skip' in resolved) return skipResolveProblemDispatch(job, dispatch, project, resolved);
		trigger = resolved;
	} else {
		const ctx = buildTriggerContext(job, project, dispatch.id, (note) => {
			decline = note;
		});
		const matched = await registry.dispatch(ctx);
		if (!matched) {
			logNoTrigger(
				{
					projectId: project.id,
					source: ctx.source,
					event: ctx.source === 'scm' ? ctx.event.kind : ctx.event.action,
					deliveryId: job.deliveryId,
				},
				decline,
			);
			return settleNoTriggerDelivery(job, project, dispatch, decline);
		}
		trigger = matched;
	}

	// The pull request this phase acts on, resolved once: it is the key the PR-scoped
	// hold is read and promoted under (issue #850), and `undefined` for the two
	// board-driven phases, which act on a card rather than a PR.
	const prRef = pullRequestRefForTrigger(project, trigger);

	// Record what the trigger resolved on the dispatch so the Queue UI can name what
	// a waiting dispatch will run, even before a run row exists — and so the
	// PR-scoped hold can see this dispatch at all (issue #850).
	try {
		await recordDispatchResolution(dispatch.id, dispatchResolutionFor(project, trigger));
	} catch (err) {
		logger.debug('Failed to record dispatch resolution (continuing)', {
			dispatchId: dispatch.id,
			error: describeError(err),
		});
	}
	// A pull request-driven phase names the pull request its ticket opened: recorded on
	// the ticket's WIP slot so the dashboard's WIP panel can follow the holder onto it
	// (issue #1192). Best-effort, and a no-op for a ticket holding no slot.
	const prTrigger = pullRequestTrigger(trigger);
	if (prTrigger) await recordTicketPullRequest(project, prTrigger);

	// Explicit automation opt-in (issues #131 and #354): the work item behind a
	// dispatch must carry the project's configured automation label before SWARM
	// starts an agent phase for it. Checked here, at the composition root, on *every*
	// dispatch — a fresh webhook, a delayed retry, a self-enqueued next phase, a
	// slot-release promotion, a reconciler republish, a manual "Retry now" — so removing
	// the label stops all later dispatches (it never terminates a run already in
	// flight). It runs before the repository's WIP limit and the in-flight guard,
	// so a skip costs no slot, no worktree, and no tokens. This
	// is also where #339's worker-eligibility check belongs: a dispatch is eligible only when the worker is
	// authorized *and* the item is opted in. Every phase is gated: the board-driven
	// ones carry their work item on the trigger, and the four SCM continuation phases
	// resolve theirs from the pull request ({@link resolveGatedWorkItem}).
	const automationLabel = resolveAutomationLabel(project.pipeline);
	const requireAssignee = resolveRequireAssignee(project.pipeline);
	// Resolved only when a work-item gate is on, so a project that opted out of
	// both (`automationLabel: ""`, no `requireAssignee`) pays no board read on an
	// SCM dispatch.
	const gatedItem =
		automationLabel || requireAssignee ? await resolveGatedWorkItem(project, trigger) : undefined;
	if (automationLabel && gatedItem && !hasAutomationLabel(gatedItem, automationLabel)) {
		logger.info('Phase skipped — work item is missing the automation label', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
			workItemId: gatedItem.id,
			label: automationLabel,
		});
		return skipIneligibleDispatch(
			job,
			dispatch,
			project,
			trigger,
			missingAutomationLabelMessage(automationLabel),
		);
	}
	// Required assignee (issue #1165): with `pipeline.requireAssignee` on, an item
	// with no assignee linked to a SWARM user is skipped at every phase, so it never
	// takes ADR-001's unassigned path onto somebody else's worker. Checked after the
	// label, which is the opt-in, so an unlabelled item reports that reason first.
	if (requireAssignee && gatedItem) {
		const reason = await unmetAssigneeRequirement(project, trigger, gatedItem);
		if (reason) return skipIneligibleDispatch(job, dispatch, project, trigger, reason);
	}

	// Repository WIP limit (issue #1185): a **new ticket's start** — Planning, or
	// Implementation of a ticket that never ran Planning — takes one of its
	// repository's `wipLimit` slots, or waits as `wip-limit` until one frees. A ticket
	// already holding a slot is admitted at once, and no pull request-driven phase
	// asks at all, so an in-flight ticket can always get the job that finishes it.
	// After the two work-item gates, so a skipped item costs no slot; before
	// `claimTaskForPhase`, whose task claim only the `finally` below releases, so a
	// deferral here leaks nothing. A late result adopted for this very phase already
	// ran — it asks nothing, as it asks the worker gate nothing. A ticket admitted as
	// already in flight is re-ranked from the board rank to in-flight work (issue
	// #1191), so any later wait of this dispatch competes ahead of new starts. A shared
	// check failure's base-branch repair (issue #1489) is exempt and asks nothing.
	if (
		isBoardTrigger(trigger) &&
		!(job.adoptedResult && adoptedResultMatchesTrigger(job.adoptedResult, trigger))
	) {
		if (await isWipExemptTicket(project, trigger)) {
			logger.info('wip-limit: base-branch repair — exempt from the WIP limit', {
				projectId: project.id,
				repository: project.repo,
				taskId: trigger.taskId,
				phase: trigger.phase,
			});
		} else {
			const admission = await admitTicket(project, trigger, dispatch.id);
			if (!admission.admitted) {
				return handleWipLimitDeferral(dispatch, job, trigger, project, admission.holders);
			}
			await rankAdmittedTicketDispatch(dispatch, admission);
		}
	}

	// Nothing may be dispatched into a task another phase is executing against: the
	// two would collide on the `task-<id>` checkout. Nothing may overtake the Planning
	// dispatch it exists to consume. And nothing may write to a pull request another
	// phase is writing to. Which collision this is decides what happens (issues #759,
	// #761 and #850, see `claimTaskForPhase`):
	//
	// - **The same phase** — a duplicate webhook, or a delayed retry that outlived
	//   the status dedup's TTL. The work is genuinely redundant, so it is dropped as
	//   `skipped-duplicate`, exactly as before.
	// - **The same phase, behind an in-process holder whose dispatch has settled** —
	//   the replacement dispatch a "Reset & restart" creates for a run whose worker is
	//   gone (issue #858), racing the parked job the router has not given up on yet.
	//   The work is wanted and nothing is coming back to run it, so it waits for the
	//   parked job to release the checkout instead of being dropped as a duplicate —
	//   which is what used to settle the run `failed` on the restart Reset had just
	//   reported.
	// - **The same dispatch, an earlier attempt still releasing** (issue #1208) — its
	//   next wake-up published before the earlier job's `finally` cleared the entry.
	//   It waits as `task-in-flight` too, whatever the phase.
	// - **A different phase, executing** — the pipeline advancing through one shared
	//   checkout. `taskId` is deliberately shared by the sequential board-driven pair
	//   (issue #498), so "Planning finished, the operator moved the card to ToDo"
	//   lands here while Planning may still be in flight. That waits for the checkout
	//   and then runs.
	// - **A Planning dispatch that has not settled, queued or executing** — asked only
	//   by Implementation (issue #761). The window is queue time *plus* execution time,
	//   which on issue #754 was over twelve minutes, the first 6.5 of them spent
	//   waiting for a worker with nothing running; an operator moving the card to ToDo
	//   in that window produced two deliveries racing to claim. A task with **no**
	//   Planning dispatch — the ordinary Backlog → ToDo path — finds no hold here and
	//   starts immediately.
	// - **A phase writing to this dispatch's pull request** (issue #850) — the
	//   collision the task key cannot see, because the four PR-driven phases carry
	//   deliberately distinct suffixed ids. A writing phase waits for the head branch;
	//   a Review, which is pinned to a head SHA that phase is about to replace, is
	//   dropped instead ({@link handlePullRequestInFlight}).
	//
	// Resolve problem (issue #1395) claims nothing here: it provisions no checkout and
	// writes to no pull request, so it neither waits behind the task's phases nor
	// holds them up — the failed run's task id it carries is not its own.
	const taskClaim =
		trigger.phase === 'resolve-problem'
			? ({ claimed: true } as const)
			: await claimTaskForPhase(project, trigger, dispatch.id);
	if (!taskClaim.claimed) {
		if (taskClaim.kind === 'pull-request') {
			return handlePullRequestInFlight(dispatch, job, taskClaim.trigger, project, taskClaim.hold);
		}
		if (taskClaim.hold.phase !== trigger.phase || taskClaim.hold.releasing) {
			return handleTaskInFlightDeferral(dispatch, job, trigger, project, taskClaim.hold);
		}
		const reason = `The ${phaseLabel(trigger.phase)} phase is already in flight for task '${trigger.taskId}'`;
		logger.info('Skipping phase — the same phase is already in flight for this task', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
		});
		// A dispatch that already waited as `task-in-flight` carries a run row; leaving
		// it `deferred` behind a terminal dispatch would have the startup backfill
		// resurrect it, so settle it with the same stated reason the automation-label
		// gate above uses.
		if (job.runId) {
			await finalizeRun(job.runId, { status: 'failed', error: reason });
		}
		if (await tryCompleteDispatch(dispatch.id, 'skipped-duplicate')) {
			await handBackDuplicateReviewClaims(trigger, project, dispatch.id);
		}
		return { status: 'skipped-in-flight', phase: trigger.phase, taskId: trigger.taskId };
	}

	let runId: string | undefined;
	// The worker whose execution claim this dispatch holds, once the fenced bind
	// persisted one. Declared out here so the `finally` can wake whatever was
	// waiting on that machine the moment the claim is released (issue #610).
	let claimedWorkerId: string | undefined;
	// A deferred outcome hands the run to `reenqueueDeferred`, which relies on
	// this durable marker to prevent a termination racing that queue hand-off
	// from resurrecting the run. Terminal outcomes consume the marker here.
	let preserveCancellationMarker = false;
	// Per-run abort signal, linked to the worker's shutdown signal (see
	// {@link linkRunAbortController}): the run is aborted by the worker's own
	// shutdown *or* a user-initiated dashboard termination (issue #166).
	const { controller: runAbort, detach } = linkRunAbortController(signal);
	try {
		// The global per-CLI default models (DB-backed app settings) — the fallback
		// tier between the project's own defaults and the coded defaults. Loaded once
		// per job, best-effort: a DB hiccup falls through to the coded defaults rather
		// than failing the run.
		const globalDefaults = await loadGlobalDefaults();
		// Which Implementation config block this dispatch runs on
		// (`isPlannedForImplementation`). The card it reads is the trigger's own
		// authoritative board re-read, so the two board-side signals cost nothing here.
		const implementationUnplanned =
			trigger.phase === 'implementation' &&
			!(await isPlannedForImplementation(project.id, trigger.taskId, trigger.workItem));

		// A dispatch settling with the late result its lost worker reported (issue
		// #1076) already ran, on the machine that result came from: it asks the gate
		// nothing, binds no claim and takes no slot, and `executePhase` adapts the
		// carried result instead of pushing. Everything after that is the ordinary
		// success tail, which is the point. Only for the phase the result came from:
		// the trigger is re-resolved from the stored event, and live PR state can send
		// an SCM continuation down a different phase than the one the lost worker ran.
		// That one runs normally — the scheduled retry is the right fallback.
		if (job.adoptedResult && !adoptedResultMatchesTrigger(job.adoptedResult, trigger)) {
			logger.warn('Dropping an adopted late result that names another phase — running it', {
				projectId: project.id,
				dispatchId: dispatch.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				adoptedPhase: job.adoptedResult.result.phase,
				adoptedTaskId: job.adoptedResult.result.taskId,
			});
			const { adoptedResult: _dropped, ...rest } = job;
			job = rest;
		}
		const adoptedSelection = job.adoptedResult?.selection;
		// The federated dispatch gate (issue #339): confirm an eligible worker may
		// take this phase — and on which configured target — *before* anything is
		// provisioned or invoked. Runs on every (re)dispatch, so a revocation between
		// attempts blocks the next one; it never touches a run already in flight.
		const selection =
			adoptedSelection ??
			(await gateDispatch(
				project,
				trigger,
				job,
				implementationUnplanned,
				dispatch.id,
				deps.gateOptions,
			));
		// Control-plane transport dispatch has no local executor (issue #407): an
		// unfederated project resolves no selection and has nowhere to run, so defer
		// durably rather than falling through to the host's local path. The throw
		// lands in the catch below as a token-free `worker-eligibility` wait — the
		// durable dispatch stays pending exactly as the no-eligible-worker path does —
		// and re-checks until a worker enrolls and connects. The message names the two
		// commands that fix it (issue #552): this is the state a single-user install
		// that never registered its own local worker lands in, and a bare
		// `worker-unavailable` would leave it watching dispatches pile up.
		if (!selection && deps.federatedOnly) {
			throw new WorkerIneligibleError(
				'worker-unavailable',
				`No worker is enrolled for project '${project.id}', so this dispatch has nowhere to run. Every deployment — a single-user install included — registers and enrolls one worker: \`swarm workers register <owner> --name <name> --cli <clis>\`, then \`swarm workers enroll <worker-id> ${project.id} --cli <clis> --active --consent\`. Waiting for a worker to enroll and connect.`,
			);
		}
		// Bind on the selected worker's identity: the host's own for the in-process
		// path, or the selected worker's live session for the control-plane transport
		// path, which claims the fenced execution slot on that worker's behalf.
		const bindIdentity = adoptedSelection
			? undefined
			: selection && deps.resolveBindIdentity
				? await deps.resolveBindIdentity(selection)
				: executionIdentity;
		const resolution: PhaseResolution = {
			globalDefaults,
			selection,
			executionIdentity: selection ? bindIdentity : undefined,
		};
		if (adoptedSelection) {
			logger.info('Settling a dispatch with an adopted late result — no gate, bind or slot', {
				projectId: project.id,
				dispatchId: dispatch.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				workerId: adoptedSelection.workerId,
			});
		} else if (selection) {
			await bindSelectedWorker(dispatch, selection, bindIdentity);
			// The claim that bind persisted *is* the worker's capacity (an active,
			// unexpired dispatch claim), so from here on this dispatch settling frees a
			// slot on that machine — which is what the `finally` promotes on (#610).
			claimedWorkerId = selection.workerId;
		}

		// The task branch an earlier run already decided (issue #1241) rides on this
		// attempt, so the run row below records it and the phase reuses it rather than
		// rendering the pattern again. Seeded before the row is written: a reused row's
		// payload is replaced by this job's.
		if (trigger.phase === 'implementation' && !job.taskBranch) {
			const taskBranch = await tryFindStoredTaskBranch(project, trigger.taskId);
			if (taskBranch) job.taskBranch = taskBranch;
		}
		// Its commit subject likewise (issue #1242), so a later attempt commits with the
		// subject the task's branch name and earlier commits already carry.
		if (trigger.phase === 'implementation' && !job.commitSubject) {
			const commitSubject = await tryFindStoredCommitSubject(project, trigger.taskId);
			if (commitSubject) job.commitSubject = commitSubject;
		}
		// And the pull request an earlier run delivered (issue #1334), so the phase can
		// tell a task whose pull request was closed unmerged — a fresh attempt from the
		// base — from an interrupted run that never delivered one, which resumes.
		if (trigger.phase === 'implementation' && !job.deliveredPullRequestUrl) {
			const deliveredPullRequestUrl = await tryFindStoredPullRequestUrl(project, trigger.taskId);
			if (deliveredPullRequestUrl) job.deliveredPullRequestUrl = deliveredPullRequestUrl;
		}

		// Record a run-history row for this agent-CLI invocation. Everything here is
		// best-effort (own try/catch inside the helpers, logged not thrown): the
		// dashboard is a secondary view, so a DB hiccup must never fail a real run.
		runId = await tryCreateRun(
			project,
			resolution,
			trigger,
			job,
			dispatch.id,
			implementationUnplanned,
		);
		// This is an execution attempt of the run (issue #1400) — unlike the pre-run
		// waits, which create or reset the same row without a worker. An adopted late
		// result runs nothing, so it opens no attempt: it reopens the lost one its reap
		// closed as deferred, and the settle below closes that with the real outcome.
		if (runId && adoptedSelection) {
			await tryReopenAdoptedRunAttempt(runId, dispatch.id, adoptedSelection.workerId);
		} else if (runId) {
			await tryOpenRunAttempt(runId, dispatch.id);
		}

		// The dispatch is now `running` against its run row; renew the lease to
		// cover this phase's own wall-clock timeout so a live run is never
		// reclaimed, while a dead one is reclaimed soon after the timeout passes.
		const effectiveTimeoutMs =
			agentOverrideFor(project, resolution, trigger.phase, job, implementationUnplanned)
				.timeoutMs ?? AGENT_TIMEOUT_MS;
		const stillClaimed = await markDispatchRunning(
			dispatch.id,
			runId,
			new Date(Date.now() + effectiveTimeoutMs + DISPATCH_LEASE_MARGIN_MS),
			dispatchResolutionFor(project, trigger),
		);
		// The conditional update matched nothing, so this dispatch row is no longer a
		// claim of ours: it was cancelled, reclaimed by the lease sweep, or deleted
		// outright — the project it belongs to was removed and the cascade took it
		// (issue #854). Whatever the cause, nothing durable would record this phase,
		// settle it, or cancel it any more, so it must not start. `projects.delete`
		// already refuses while a dispatch is executing and holds the locks that keep a
		// claim from slipping into its window ({@link deleteIdleProjectFromDb}); this is
		// the worker-side half of that, and the general answer to a claim that stopped
		// being ours between claiming and running. The run row, if one was written, is
		// left to the orphan/stale sweeps that already own exactly this case, rather
		// than overwriting a status a cancellation may have just set.
		if (!stillClaimed) {
			const reason = 'The dispatch was cancelled, reclaimed, or deleted before the phase started';
			logger.warn("Abandoning phase — the dispatch is no longer this worker's claim", {
				projectId: project.id,
				dispatchId: dispatch.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
			});
			await handBackRefusedDispatchClaim(trigger, project);
			return { status: 'dispatch-refused', reason };
		}

		// Make this run cancellable by id and honour a cancellation that already
		// landed (a deferred run terminated as its retry was dequeued).
		const cancelledBeforeStart = await beginRunCancellationTracking(runId, runAbort);
		// …and then don't run it at all (issue #912). This used to fall straight
		// through to `executePhase` with an already-aborted signal, which only ever
		// reached the *agent*: everything the phase does before spawning one — the
		// dependency gate, worktree provisioning, and the board move reporting the
		// pickup — ran regardless. So a run killed before it started still moved its
		// card into the phase's own column and then settled, leaving the card in "In
		// progress" with no run and nothing that would ever pick it up (dependency
		// recheck skips a card whose status already matches the phase). Throwing here
		// pushes no assignment and touches no board; `handlePhaseFailure`'s
		// `RunTerminatedError` branch settles exactly the outcome this path produced
		// before — `phase-failed` + `cancelled` + a `user-terminated` diagnosis.
		if (cancelledBeforeStart) {
			logger.info('Refusing to start a phase whose cancellation was already recorded', {
				projectId: project.id,
				dispatchId: dispatch.id,
				phase: trigger.phase,
				taskId: trigger.taskId,
				runId,
			});
			throw new RunTerminatedError(RUN_CANCELLED_MESSAGE);
		}

		// Run the resolved phase — the control-plane transport executor pushes a
		// `TaskAssignment` to the selected worker and awaits its result (issue #407).
		// Everything around this call — run-row lifecycle, dispatch settle, self-
		// enqueue, merge automation, cancellation — is this module's shared machine.
		const result = await deps.executePhase({
			trigger,
			project,
			resolution,
			job,
			runId,
			signal: runAbort.signal,
			implementationUnplanned,
			dispatch,
		});
		// A run the harness killed for exceeding its wall-clock timeout is a terminal
		// failure, even in the rare case the agent trapped SIGTERM and still exited 0
		// before SIGKILL (so the phase read a stale/partial hand-off and "succeeded").
		// Re-route it through the failure path so the row finalizes `failed` with
		// `timedOut: true` rather than a contradictory `completed` (issue #165).
		if (result.agent.timedOut) {
			throw agentRunError(
				result.agent,
				`${phaseLabel(trigger.phase)} agent exceeded its wall-clock timeout`,
				` for task '${trigger.taskId}'`,
			);
		}
		// The phase itself logs the scannable `Phase finished - <label>` line (it
		// carries the run's result — PR URL, verdict, …); this is just the
		// orchestration-level echo, kept at debug so success shows one finish line.
		// A Resolve problem run succeeds only on a `resolved`, `already-resolved` or
		// `handed-off` report backed by a bug report it filed (issues #1395, #1441,
		// #1462) — read here, where the database is. Anything else throws a terminal
		// failure carrying the summary and the actions tried, which the shared failure
		// path records on the run and the board item. An `already-resolved` settle
		// carries a headline saying why there was nothing to resolve, and a
		// `handed-off` one a headline saying what a person must do; both are recorded
		// on the completed run, and the outcome itself as `resolve_problem_outcome`.
		let completedHeadline: string | undefined;
		let resolveProblemOutcome: ResolveProblemSettle['outcome'] | undefined;
		if (trigger.phase === 'resolve-problem') {
			const settle = await verifyResolveProblemOutcome({
				runId,
				report: result.resolveProblem,
				agent: result.agent,
				subject: trigger.redHead ? 'red-head' : trigger.ticket ? 'ticket' : 'failed-run',
			});
			completedHeadline = settle.headline;
			resolveProblemOutcome = settle.outcome;
		}
		logger.debug('Job phase completed', {
			projectId: project.id,
			phase: trigger.phase,
			taskId: trigger.taskId,
		});
		await finalizeRun(
			runId,
			{
				status: 'completed',
				engine: result.agent.cli,
				exitCode: result.agent.exitCode,
				timedOut: result.agent.timedOut,
				durationMs: result.agent.durationMs,
				usage: result.agent.usage,
				// Only a Review run carries a verdict; every other phase leaves it
				// undefined, so the column is written only for reviews (issue #218).
				reviewVerdict: result.verdict,
				// Same: only a Review run carries a safety-cap slot/automation outcome
				// (issue #235).
				reviewOrdinal: result.reviewOrdinal,
				reviewAutomationOutcome: result.automationOutcome,
				// Same again: only a Review run that declared a fold-in carries one
				// (issue #953).
				reviewAbsorbed: result.absorbed,
				// Only a PR-producing phase (Implementation) reports one; every other
				// phase leaves the attribution column untouched (ADR-004 §4, issue #398).
				producedPrUrl: result.prUrl,
				planningScope: result.planningScope,
				...(completedHeadline ? { error: completedHeadline } : {}),
				resolveProblemOutcome,
				// Only a Respond-to-CI `no-fix` run reports a diagnosis (issue #1488).
				ciDiagnosis: result.ciDiagnosis,
			},
			result.agent,
		);
		await tryCompleteDispatch(dispatch.id, 'phase-succeeded');
		if (trigger.phase === 'planning' || trigger.phase === 'implementation') {
			await selfEnqueueNextPhase(project, trigger.workItem.id, result.movedTo);
			// Every other card this phase advanced to the same status — a split's
			// prepared children under `autoAdvance` (issue #911). They need their own
			// synthetic job for the same reason the source task does: the move is
			// SWARM's own, so the webhook for it is dropped, and nothing else would ever
			// start them. Each is re-read authoritatively by `pm-status`, so the phase it
			// starts is resolved in one place and the dependency gate still defers a
			// child whose predecessors are open.
			for (const advancedItemId of result.advancedItemIds ?? []) {
				await selfEnqueueNextPhase(project, advancedItemId, result.movedTo);
			}
		}
		// Ordering matters: this must run *after* `tryCompleteDispatch` above. The
		// merge dispatch it persists is linked to this same `runId`, and the
		// partial unique `uq_dispatches_active_run` index (issue #284) allows only
		// one non-terminal dispatch per run — creating it while the Review dispatch
		// is still active would raise a unique violation that `requestMergeAutomation`
		// only swallows, silently dropping the merge. Completing the Review dispatch
		// first drops it out of that partial index, so the insert is safe.
		await requestMergeAutomationIfEligible(trigger, project, runId, result.verdict);
		// After `tryCompleteDispatch` for the same reason the merge dispatch is: the
		// recovery it may enqueue is immediately claimable, and it re-enters the
		// `pr-review` handler for the very PR+head this dispatch is settling — so
		// this one is made terminal first rather than left racing its own successor.
		await scheduleCiRecoveryIfNoFix(trigger, project, result);
		// After `tryCompleteDispatch` too: the merge dispatch this wakes is the one
		// that asked for the catch-up, and it must not find this run still active.
		await handBackWorkerBranchUpdate(trigger, project, result);
		await supersedeApprovalsAfterConflictPush(trigger, project);
		return {
			status: 'phase-succeeded',
			phase: trigger.phase,
			taskId: trigger.taskId,
			exitCode: result.agent.exitCode,
			signal: result.agent.signal,
			timedOut: result.agent.timedOut,
			durationMs: result.agent.durationMs,
		};
	} catch (err) {
		const outcome = await handlePhaseFailure(err, job, trigger, project, runId, dispatch.id);
		preserveCancellationMarker = outcome.status === 'phase-deferred';
		// Reconcile the terminated run's checkout before the `finally` clears
		// cancellation tracking.
		await finalizeFailedRun(runId, outcome, err, { project, taskId: trigger.taskId });
		// …and the row a continuation *carries*, which the settle above cannot reach
		// because the gate refuses before this dispatch has a run of its own (#954).
		await failCarriedRunAfterGateRefusal(runId, job, outcome, err);
		// Settle the durable dispatch to match: a deferral persists its derived
		// retry intent *before* any wake-up is queued (crash-safe — issue #284); a
		// user termination cancels rather than fails, so nothing resurrects it.
		// All swallowed on error: a bookkeeping failure must never rethrow into a
		// BullMQ retry that would re-run a non-idempotent agent — a dispatch left
		// `leased`/`running` is reclaimed by the reconciler's lease sweep instead.
		try {
			if (outcome.status === 'phase-deferred') {
				await settleDispatchRetry(dispatch, job, outcome);
				// A start blocked on an unfinished prerequisite has not really started
				// (issue #1185): holding its slot would keep that prerequisite — which
				// may be the next ticket waiting for one — from ever starting. The
				// re-check re-admits it like any new start.
				if (outcome.dependencyRecheck && isBoardTrigger(trigger)) {
					await releaseTicketSlot(project.id, project.repo, trigger.taskId, 'dependency-wait');
				}
			} else if (outcome.status === 'phase-failed') {
				if (outcome.cancelled) {
					await cancelClaimedDispatch(dispatch.id, RUN_CANCELLED_MESSAGE);
				} else {
					await failDispatch(dispatch.id, outcome.error);
				}
			}
		} catch (settleErr) {
			logger.error('Failed to settle dispatch after phase failure (lease sweep will repair)', {
				dispatchId: dispatch.id,
				error: describeError(settleErr),
			});
		}
		// A Review that ended terminally without delivering a verdict owes the PR+SHA
		// slot back (issue #1019), so the retry this failure invites is evaluated on
		// its merits rather than dropped as a duplicate of the run that never
		// happened. Placed after the dispatch settle for the same reason the other
		// hand-backs are placed where they are: this dispatch is terminal first, so a
		// sibling event taking the freed slot cannot collide with it.
		await releaseFailedReviewClaim(outcome, err, trigger, project);
		// A cancelled Respond-to-CI hands the slot back too — it never posts a verdict
		// (issue #1053).
		await releaseCancelledCiFixClaim(outcome, trigger, project);
		return outcome;
	} finally {
		// Detach the shutdown listener and drop this run from the cancellation
		// registry now that it has settled. A deferred outcome deliberately keeps
		// its marker until `reenqueueDeferred` observes it: a dashboard termination
		// can land after `deferred` is persisted but before the retry is queued.
		// Terminal outcomes clear it so a stale request cannot terminate a later
		// re-run that reuses this run id. A clear that actually removes a pending
		// marker is the audit record that the cancellation took effect (issue #913),
		// which is why this hands over the run's identity rather than only its id.
		detach();
		if (runId) {
			unregisterRunController(runId);
			if (!preserveCancellationMarker) {
				await clearRunCancellation(runId, {
					action: 'run-settled',
					projectId: project.id,
					taskId: trigger.taskId,
					phase: trigger.phase,
				});
			}
		}
		// The same move for the *worker* whose claim this dispatch held (issue #610):
		// it has just settled — success, failure, cancellation, or deferral alike — so
		// that machine has capacity again and whatever was deferred waiting for it can
		// start now instead of at the end of its 5-minute re-check interval. This is
		// the capacity-freed signal for a federated transport worker too: the settle
		// happens here, after the remote phase reported its result. Fully swallowed
		// inside the promotion — a queue hiccup must never fail a settled run.
		if (claimedWorkerId) {
			await promoteAvailabilityWaitsForWorker(claimedWorkerId, 'capacity-freed');
		}
		// The task's checkout is free again — success, failure, cancellation, or
		// deferral alike — so start whatever was waiting for exactly that (issue #759).
		// Order matters both ways: delete first, so a woken dispatch cannot read a stale
		// holder out of the map; and promote from the `finally`, because by now every
		// settle path (`tryCompleteDispatch`, `failDispatch`, `cancelClaimedDispatch`,
		// `settleDispatchRetry`, and the capacity `deferDispatchToPending`) has already
		// left `leased`/`running`, so the woken dispatch's durable read no longer sees
		// this one. Fully swallowed inside the promotion — a queue hiccup must never fail
		// a settled run.
		//
		// Resolve problem took no task claim (see `claimTaskForPhase` above), so it has
		// none to release — and deleting the entry would drop the real holder's. Its
		// run-bound credential, though, is revoked at every settle, deferral included
		// (a retry mints its own).
		if (trigger.phase === 'resolve-problem') {
			await revokeResolveProblemAccess(runId);
		} else {
			inFlightPhaseByTask.delete(trigger.taskId);
			await promoteTaskInFlightWaits(project.id, trigger.taskId);
		}
		// The same move for the pull request's head branch (issue #850), placed here for
		// the same reason: by now every settle path has left `leased`/`running`, so a
		// woken writer's own read no longer sees this one. Only a *writing* phase can be
		// held behind, so only its settle has waiters to wake — a Review neither holds
		// the pull request nor is waited for.
		if (prRef && BRANCH_WRITING_PHASES.some((phase) => phase === trigger.phase)) {
			await promotePullRequestInFlightWaits(project.id, prRef.repository, prRef.prNumber);
		}
	}
}
