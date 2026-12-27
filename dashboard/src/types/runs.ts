import { z } from 'zod';

/**
 * Run status/phase filter values, mirroring the router's `RunStatusEnum`/
 * `RunPhaseEnum` (`src/api/routers/runs.ts`). The web package doesn't import
 * server modules, so these are re-declared here as the single source for the
 * UI layer — reused by both the global `/runs` route search schema and the
 * project-scoped Runs panel so a new phase/status only has to be added once.
 * Zod is the source of truth per `ai/CODING_STANDARDS.md`; the types are
 * `z.infer`'d rather than hand-written.
 */
export const runStatusFilterSchema = z.enum([
	'running',
	'completed',
	'failed',
	'deferred',
	'checkpointed',
]);
export type RunStatusFilter = z.infer<typeof runStatusFilterSchema>;

export const runPhaseFilterSchema = z.enum([
	'planning',
	'implementation',
	'review',
	'respond-to-review',
	'respond-to-ci',
	'resolve-conflicts',
	// An attempt on one failed run (issue #1395).
	'resolve-problem',
	// A worker-update run's `phase` (issue #971) — machine maintenance rather than a
	// `TriggerPhase`, so the list can isolate it the same way it isolates any phase.
	'worker-update',
]);
export type RunPhaseFilter = z.infer<typeof runPhaseFilterSchema>;

/**
 * Mirrors `CancellationOriginSchema` (`src/queue/cancellation.ts`, issue #308) —
 * the dashboard package doesn't import server modules, so this re-declares the shape
 * here the same way `runStatusFilterSchema` mirrors the router's status enum.
 * A cancellation's recorded origin: at minimum distinguishes the supported
 * dashboard/API termination action from an unknown/external marker (which has
 * no record at all — see `RunRow.cancellation`). `board-backlog` (issue #1451)
 * is the same Terminate made because the run's board card was moved to Backlog;
 * `board-move` (issue #1482) is a *queued* board-driven phase retired because its
 * card left the column that asked for it.
 */
export const cancellationOriginSchema = z.object({
	source: z.enum(['dashboard', 'api', 'board-backlog', 'board-move']),
	actor: z.string().optional(),
	requestedAt: z.string(),
	requestId: z.string().optional(),
});
export type CancellationOrigin = z.infer<typeof cancellationOriginSchema>;

/**
 * Mirrors `FailureDiagnosisSchema` (`src/worker/failure-diagnosis.ts`). The web
 * package does not import worker modules, so it declares the persisted shape at
 * this boundary and keeps the raw run error separate for technical detail.
 */
export const failureDiagnosisSchema = z.object({
	kind: z.enum([
		'likely-scope-exceeded',
		'provider-stalled-early',
		'provider-rate-limit',
		'provider-capacity',
		'launch-or-authentication',
		'worker-shutdown',
		'user-terminated',
		'continuation-budget-exhausted',
		'continuation-no-progress',
		'commit-unavailable',
		'nothing-to-deliver',
		'merge-verification-refused',
		'review-waiting-for-checks',
		'review-provider-unreachable',
		'approved-head-needs-operator',
		'ci-fix-attempts-exhausted',
		'shared-check-failure',
		'shared-check-repair-exhausted',
	]),
	title: z.string(),
	message: z.string(),
	recovery: z.string(),
	/** `shared-check-failure` only: the episode the report belongs to (issue #1493). */
	episodeId: z.string().optional(),
});
export type FailureDiagnosis = z.infer<typeof failureDiagnosisSchema>;

/**
 * Mirrors `SharedCheckRepairSchema` (`src/dispatch/shared-check-repair-state.ts`,
 * issue #1493) — a shared check failure episode's base-branch repair, read by the
 * server from the episode row and the repair task's runs, never from the board.
 */
export const sharedCheckRepairSchema = z.object({
	state: z.enum(['none', 'in-progress', 'merged', 'exhausted']),
	workItemUrl: z.string().optional(),
	prUrl: z.string().optional(),
});
export type SharedCheckRepair = z.infer<typeof sharedCheckRepairSchema>;

/**
 * Mirrors `CheckpointSchema` (`src/pipeline/checkpoint.ts`) — the Tier 2 hand-off
 * a `checkpointed` run was settled with (`docs/CHECKPOINTS.md`, issue #503). The
 * dashboard package can't import that module (it reads git and the filesystem),
 * so the shape is re-declared here the same way `failureDiagnosisSchema` mirrors
 * the worker's. Keep the two in step; the server's schema stays the validator.
 */
export const checkpointSchema = z.object({
	/** The phase that wrote it — a continuation never adopts another phase's checkpoint. */
	phase: z.string(),
	/** What the stopped agent finished, and a continuation must not re-derive. */
	completed: z.array(z.string()),
	/** What is still left, in order — the remainder a continuation picks up. */
	remaining: z.array(z.string()),
	/** Decisions/caveats carried over rather than re-decided. */
	decisions: z.array(z.string()),
	/** The paths it claims it left changed, by change kind. */
	workingTree: z.object({
		modified: z.array(z.string()),
		added: z.array(z.string()),
		deleted: z.array(z.string()),
	}),
});
export type Checkpoint = z.infer<typeof checkpointSchema>;

/**
 * Mirrors the server `runs.queued` contract (`QueuedRunSchema`,
 * `src/queue/queued-runs.ts`) for a job enqueued in BullMQ but not yet picked up
 * by the worker (issue #234). The web package doesn't import server modules, so
 * this re-declares the shape here the same way `runStatusFilterSchema` mirrors
 * the router's status enum — keep it exactly in step with the server schema.
 *
 * `phaseHint` is best-effort (derived without a GitHub lookup), so it is NOT the
 * same closed set as {@link runPhaseFilterSchema}: `board` covers Planning/Impl
 * before authoritative dispatch, and `unknown` is a real value — but only for an
 * event kind the server couldn't classify. Whether a board dispatch can start a
 * phase at all is a decided fact once its card has been read, and is carried by
 * {@link queuedBoardOutcomeSchema} instead (issue #570).
 */
export const queuedPhaseHintSchema = z.enum([
	'board',
	'planning',
	'implementation',
	'review',
	'respond-to-review',
	'respond-to-ci',
	'resolve-conflicts',
	'resolve-problem',
	'merge-automation',
	'worker-update',
	'unknown',
]);
export type QueuedPhaseHint = z.infer<typeof queuedPhaseHintSchema>;

/**
 * Mirrors `QueuedBoardOutcomeSchema` (`src/queue/queued-runs.ts`, issue #570):
 * what a live board read proved about a fresh board dispatch — `starts-phase`
 * when the card's current status maps to Planning/Implementation, `no-trigger`
 * when it maps to none (SWARM's own `inProgress` status report echoing back, a
 * card being filed, a backlog reorder). Absent means undetermined: no board read,
 * a failed one, or a dispatch whose phase the board no longer decides.
 */
export const queuedBoardOutcomeSchema = z.enum(['starts-phase', 'no-trigger']);
export type QueuedBoardOutcome = z.infer<typeof queuedBoardOutcomeSchema>;

/**
 * The queue-facing state of a waiting dispatch (mirrors
 * `PendingJobStateSchema`, issue #284): `waiting`/`prioritized` for
 * eligible-now work, `blocked` for a dispatch an event has to wake — the task's
 * own checkout freeing (issue #759), or a slot freeing in its repository's WIP
 * limit (issue #1185) — `delayed` for a scheduled retry/recheck.
 */
export const queuedRunStateSchema = z.enum(['waiting', 'prioritized', 'delayed', 'blocked']);
export type QueuedRunState = z.infer<typeof queuedRunStateSchema>;

/** Why a waiting dispatch isn't running (mirrors `QueuedWaitReasonSchema`). */
export const queuedWaitReasonSchema = z.enum([
	'rate-limit',
	'agent-capacity',
	'timeout',
	'worker-shutdown',
	'delivery',
	'worktree-exists',
	'stalled',
	'commit-unavailable',
	'provider-unavailable',
	'transport-lost',
	'cli-login-retry',
	'late-result',
	'preserved-work-retry',
	'recheck',
	'dependency',
	'review-claim',
	'mergeability',
	'read-failed',
	'worker-eligibility',
	'worker-authorization',
	'worker-rate-limited',
	'worker-cli-logged-out',
	'admin-worker',
	'preserved-worker',
	'task-in-flight',
	'pr-in-flight',
	'merge-queue',
	'wip-limit',
	'manual-retry',
	'recovered',
]);
export type QueuedWaitReason = z.infer<typeof queuedWaitReasonSchema>;

/** The normalized SCM lifecycle event kind a review-gate job's metadata was derived from (mirrors `ReviewGateSourceEventSchema`). */
export const queuedReviewGateSourceEventSchema = z.enum(['pull-request', 'checks']);
export type QueuedReviewGateSourceEvent = z.infer<typeof queuedReviewGateSourceEventSchema>;

/**
 * Mirrors the server `QueuedReviewGateSchema` (`src/queue/queued-runs.ts`,
 * issue #275): diagnostic metadata for a `review`-hinted SCM job — a normalized
 * lifecycle event *entering* the review-gate, not proof a Review agent is
 * already queued. Present only when the job carries the PR number and head SHA
 * needed to classify it safely.
 */
export const queuedReviewGateSchema = z.object({
	sourceEvent: queuedReviewGateSourceEventSchema,
	/** The normalized `action` on the source event (e.g. `opened`, `updated`, `completed`). */
	sourceAction: z.string().optional(),
	/** The PR head commit SHA this event evaluates — the review dispatch dedup key. */
	headSha: z.string(),
	/** Deferred aggregate-check recheck attempt count, when this job is a coalesced recheck. */
	recheckAttempt: z.number().int().nonnegative().optional(),
	/**
	 * Deferred *read-failure* recheck attempt count (issue #742) — the separate
	 * budget a defer draws on when the read never answered at all, so a waiting
	 * recheck shows a source-control outage being outlasted rather than passing it
	 * off as CI still running.
	 */
	readFailureRecheckAttempt: z.number().int().nonnegative().optional(),
});
export type QueuedReviewGate = z.infer<typeof queuedReviewGateSchema>;

export const queuedRunSchema = z.object({
	/** The canonical dispatch id (issue #284) — the handle Put back operates on. */
	jobId: z.string(),
	projectId: z.string(),
	/**
	 * `worker-update` is the machine-scoped kind (issue #972): it names no
	 * repository, no pull request and no board item — only a machine being moved to
	 * a build.
	 */
	type: z.enum(['scm', 'pm', 'merge-automation', 'worker-update', 'resolve-problem']),
	providerId: z.string().optional(),
	state: queuedRunStateSchema,
	phaseHint: queuedPhaseHintSchema,
	/** Why this dispatch is waiting, when it recorded a reason. */
	waitReason: queuedWaitReasonSchema.optional(),
	/**
	 * A `dependency` wait only — the unfinished prerequisites it waits on (mirrors the
	 * server field, issue #1087). `url` is present only when the server judged it a
	 * linkable `http:`/`https:` URL. Absent when the server recorded none.
	 */
	blockers: z.array(z.object({ reference: z.string(), url: z.string().optional() })).optional(),
	/**
	 * A `wip-limit` wait only — its repository's `in flight / limit` (mirrors the
	 * server field, issue #1192). Absent when the server could not read it.
	 */
	wipUsage: z
		.object({ inFlight: z.number().int().nonnegative(), limit: z.number().int().positive() })
		.optional(),
	/** The run row this dispatch retries, when one exists (deferred runs). */
	runId: z.string().optional(),
	/** Deferred-retry attempt counter. */
	attempt: z.number().int().nonnegative().optional(),
	/** `github` and `merge-automation` jobs only — `owner/repo`. */
	repo: z.string().optional(),
	/** `github` and `merge-automation` jobs only — the PR/issue number. */
	prNumber: z.string().optional(),
	/** `pm` jobs only — the opaque board item id. */
	workItemNodeId: z.string().optional(),
	/** `pm` jobs only — the provider's display-only content descriptor (`Issue`, `PullRequest`, …). */
	contentType: z.string().optional(),
	/** `pm` jobs only — what a board read proved about this dispatch's trigger (issue #570). */
	boardOutcome: queuedBoardOutcomeSchema.optional(),
	/** Resolved backing Issue/PR title for a board job, when available. */
	workItemTitle: z.string().optional(),
	/** Resolved backing Issue/PR URL for a board job, when available. */
	workItemUrl: z.string().optional(),
	/**
	 * Effective queue priority: 0 is the default, positive is a demotion
	 * (board-driven work), negative outranks everything already waiting (a worker
	 * self-update, issue #972). Signed rather than non-negative — a negative that
	 * failed the parse would take the whole queued-runs response down.
	 */
	priority: z.number().int(),
	/** ISO 8601 — when the job was enqueued. */
	enqueuedAt: z.string(),
	/**
	 * ISO 8601 — when the dispatch became eligible; the `blocked` bucket's ordering
	 * key, distinct from `enqueuedAt` (mirrors the server
	 * `QueuedRunSchema.availableAt`, issue #374).
	 */
	availableAt: z.string(),
	/** ISO 8601 — `delayed` jobs only, scheduled run time. */
	runsAt: z.string().optional(),
	/**
	 * Present only for a `review`-hinted `github` job carrying the PR number and
	 * head SHA needed to classify it safely (see {@link queuedReviewGateSchema}).
	 */
	reviewGate: queuedReviewGateSchema.optional(),
});
export type QueuedRun = z.infer<typeof queuedRunSchema>;

/** Mirrors `WipTicketStateSchema` (`src/queue/wip-usage.ts`, issue #1192). */
export const wipTicketStateSchema = z.enum([
	'running',
	'waiting-on-pipeline',
	'waiting-on-operator',
]);
export type WipTicketState = z.infer<typeof wipTicketStateSchema>;

/** Mirrors `WipOperatorReasonSchema` (`src/queue/wip-usage.ts`, issue #1192). */
export const wipOperatorReasonSchema = z.enum([
	'review-cap-reached',
	'plan-awaiting-greenlight',
	'approved-awaiting-merge',
	'stalled',
	'failed',
	'terminated',
]);
export type WipOperatorReason = z.infer<typeof wipOperatorReasonSchema>;

/** Mirrors `WipPipelineReasonSchema` (`src/queue/wip-usage.ts`, issue #1203). */
export const wipPipelineReasonSchema = z.enum(['waiting-for-checks']);
export type WipPipelineReason = z.infer<typeof wipPipelineReasonSchema>;

/** Mirrors `WipResolveProblemStateSchema` (`src/queue/wip-usage.ts`, issues #1428, #1462). */
export const wipResolveProblemStateSchema = z.enum([
	'queued',
	'running',
	'resolved',
	'handed-off',
	'unresolved',
]);
export type WipResolveProblemState = z.infer<typeof wipResolveProblemStateSchema>;

/**
 * Mirrors the server `runs.wip` contract (`WipUsageEntrySchema`,
 * `src/queue/wip-usage.ts`, issue #1192) — one repository's WIP limit in use and the
 * tickets holding its slots. Keep it exactly in step with the server schema. Whether
 * a holder waits on the operator is the server's verdict; nothing here re-derives it.
 */
export const wipUsageEntrySchema = z.object({
	projectId: z.string(),
	repository: z.string(),
	limit: z.number().int().positive(),
	inFlight: z.number().int().nonnegative(),
	waiting: z.number().int().nonnegative(),
	tickets: z.array(
		z.object({
			taskId: z.string(),
			workItemId: z.string().optional(),
			workItemTitle: z.string().optional(),
			workItemUrl: z.string().optional(),
			openedPhase: z.string(),
			/** ISO 8601 — when the ticket took its slot. */
			openedAt: z.string(),
			state: wipTicketStateSchema,
			operatorReason: wipOperatorReasonSchema.optional(),
			pipelineReason: wipPipelineReasonSchema.optional(),
			/** `waiting-on-operator` only: the run hosting the action that moves it (issue #1379). */
			actionRunId: z.string().optional(),
			phase: z.string().optional(),
			prNumber: z.string().optional(),
			prUrl: z.string().optional(),
			lastActivityAt: z.string().optional(),
			/** The latest run in the deciding unit, when there is one (issue #1425). */
			latestRunId: z.string().optional(),
			/**
			 * `waiting-on-operator` only: the Resolve problem attempt on the holder's
			 * current situation, when one exists (issue #1428).
			 */
			resolveProblem: z
				.object({
					runId: z.string().optional(),
					state: wipResolveProblemStateSchema,
					message: z.string().optional(),
					at: z.string(),
				})
				.optional(),
			/**
			 * `waiting-on-operator` only, when the latest run is a shared check failure's
			 * report: that episode's base-branch repair (issue #1493).
			 */
			sharedCheckRepair: sharedCheckRepairSchema.optional(),
		}),
	),
});
export type WipUsageEntry = z.infer<typeof wipUsageEntrySchema>;
export type WipTicket = WipUsageEntry['tickets'][number];

/**
 * The liveness unit one stalled item names (mirrors `ItemLivenessUnitKindSchema`,
 * `src/dispatch/item-liveness.ts`, issue #840): the four SCM-driven phases of one
 * pull request folded onto the PR itself, or the two board-driven phases of one
 * card.
 */
export const stalledItemUnitSchema = z.enum(['pull-request', 'work-item']);
export type StalledItemUnit = z.infer<typeof stalledItemUnitSchema>;

/**
 * Mirrors the server `runs.stalled` contract (`StalledItemSchema`,
 * `src/dispatch/item-liveness.ts`, issue #840) — a work item with no forward
 * path: no live run, no non-terminal dispatch, and no recorded hand-off
 * explaining the silence. The dashboard package doesn't import server modules, so
 * this re-declares the shape here the same way {@link queuedRunSchema} mirrors
 * `src/queue/queued-runs.ts` — keep it exactly in step with the server schema.
 *
 * "Stalled" is a computed view, never a persisted status: the server derives it
 * on every read and sorts longest-silent first, so nothing on the client re-sorts
 * or caches a verdict.
 */
export const stalledItemSchema = z.object({
	projectId: z.string(),
	/** `owner/repo` — the run's own recorded repository (issue #683). */
	repository: z.string(),
	unit: stalledItemUnitSchema,
	/** The PR number for a `pull-request` unit, the task id for a `work-item` one. */
	reference: z.string(),
	/** The latest run's own `task_id` — what a worktree/branch is named for. */
	taskId: z.string(),
	/** The phase the unit stopped in. */
	phase: z.string(),
	runId: z.string(),
	runStatus: z.string(),
	prNumber: z.string().optional(),
	/**
	 * That pull request's web URL, already resolved **server-side** through the
	 * project's own SCM provider (`SCMProvider.pullRequestUrl`) — so a GitLab merge
	 * request and a Bitbucket pull request link to their own hosts instead of the
	 * `github.com/<repo>/pull/<n>` the client would otherwise assemble. Optional:
	 * absent for a `work-item` unit, for a row with no `prNumber`, and for a project
	 * whose provider does not resolve.
	 */
	prUrl: z.string().optional(),
	prTitle: z.string().optional(),
	workItemId: z.string().optional(),
	workItemTitle: z.string().optional(),
	workItemUrl: z.string().optional(),
	/** ISO 8601 — when the unit last moved. */
	lastActivityAt: z.string(),
	stalledForMs: z.number().int().nonnegative(),
});
export type StalledItem = z.infer<typeof stalledItemSchema>;

/**
 * Mirrors `AgentUsage` (`src/harness/usage.ts`) — the dashboard package doesn't
 * import server modules, so this hand-mirrors the shape the same way `RunRow`
 * hand-mirrors the DB row.
 */
export interface AgentUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheCreationTokens?: number;
	reasoningTokens?: number;
	totalTokens?: number;
}

/**
 * Mirrors the server `RunAttribution` (`src/api/routers/runs.ts`, issue #446):
 * display labels for the worker that executed a run and the SWARM user who owns
 * it, resolved server-side from the row's `workerId`/`workerUserId`. A name is
 * null when the worker/user row no longer resolves; the ids ride along so the UI
 * can fall back to one instead of showing nothing — except on a maintenance run,
 * whose `workerName` falls back server-side to the machine name the run itself
 * recorded (issue #971).
 */
export interface RunAttribution {
	workerId: string | null;
	workerName: string | null;
	userId: string | null;
	userDisplayName: string | null;
}

/**
 * Mirrors the server `PendingRunRequest` (`src/api/routers/runs.ts`, issue #561):
 * an operator request against the run that has been accepted but has not taken
 * effect yet, so the matching button must stay disabled and say what it is
 * waiting for.
 *
 * *Derived* server-side on every `runs.getById` read — from the durable Redis
 * cancellation marker for a `running` run, and from the run's waiting
 * `manual-retry` dispatch otherwise — not a column, and never the local
 * mutation's lifetime. That is what makes it survive a reload and read the same
 * for every viewer of the run rather than only the operator who clicked.
 */
/**
 * Mirrors the server `RunPreservedWorker` (`src/api/routers/runs.ts`, issue #567):
 * the machine holding this run's preserved checkout, or — once an operator has
 * restarted the run instead of continuing it — the machine whose preserved work
 * was discarded.
 *
 * A continuation runs *only* on the preserved machine, and waits for it without a
 * timeout, so the run has to be able to say which machine that is for as long as it
 * waits. Resolved server-side on every `runs.getById` read, so it reads the same for
 * every viewer rather than only for whoever triggered the wait.
 */
export interface RunPreservedWorker {
	state: 'preserved' | 'abandoned';
	workerId: string;
	/** Null when the worker row no longer resolves — fall back to the id. */
	workerName: string | null;
	/**
	 * Whether the run is *currently* blocked on that machine, resolved server-side
	 * from the active dispatch's `preserved-worker` wait reason — not from the run's
	 * status, which cannot tell the unbounded pin wait from an ordinary rate-limit
	 * deferral that merely also preserved its checkout.
	 */
	waiting: boolean;
	/**
	 * When the wait is the **bounded** one for a pinned machine that lost its
	 * transport under this run (issue #1141), the ISO instant SWARM stops waiting and
	 * fails the run. `null` while not waiting and for the unbounded wait.
	 */
	waitEndsAt: string | null;
}

/**
 * Mirrors the server `RunLateResultAccepted` (`src/api/routers/runs.ts`, issue
 * #1076): the machine whose late `succeeded` result settled this run after its
 * transport had been lost, so the phase was not run again.
 */
export interface RunLateResultAccepted {
	workerId: string;
	/** Null when the worker row no longer resolves — fall back to the id. */
	workerName: string | null;
}

export interface PendingRunRequest {
	action: 'terminate' | 'restart';
	/** ISO 8601 — when the request was recorded; null when only the bare marker exists. */
	requestedAt: string | null;
	/** ISO 8601 upper bound of the wait, when the run records one; null otherwise. */
	waitUntil: string | null;
}

export interface RunRow {
	id: string;
	projectId: string;
	/**
	 * What kind of work this run records — mirrors the `kind` column (issue #971).
	 * `'pipeline'` for a phase run against a repository; a maintenance kind
	 * (`'worker-update'`) for a run that moves one machine to a build. It is the
	 * discriminator: a surface telling the two apart reads this, never a null
	 * coordinate and never `phase`.
	 */
	kind: string;
	/**
	 * The repository this run acted on, in `owner/repo` form — mirrors the
	 * `repository` column (issue #683). Every run-facing surface builds its PR link
	 * from this rather than from the owning project's `repo` (issue #691): a project
	 * id identifies a repository only while the project owns exactly one.
	 *
	 * **Null for a maintenance run** (issue #971): it acts on no repository.
	 */
	repository: string | null;
	/** Null for a maintenance run, for {@link RunRow.repository}'s reason (issue #971). */
	taskId: string | null;
	/**
	 * The build a maintenance run is moving its machine to — mirrors the
	 * `maintenance_target` column (issue #971). Null for a pipeline run. Together with
	 * the machine named by {@link RunRow.workerName} it is what a maintenance row says
	 * instead of a work item.
	 */
	maintenanceTarget: string | null;
	/**
	 * The per-machine request id a maintenance run was created for — mirrors the
	 * `maintenance_request_id` column (issue #971). Null for a pipeline run.
	 */
	maintenanceRequestId: string | null;
	/**
	 * What became of a maintenance run's request — mirrors the `maintenance_outcome`
	 * column (issue #1510): `restarting` while a machine that applied has not come back,
	 * `updated` once it did on the requested build, `already-current`,
	 * `never-came-back`, or `failed`. `null` until the machine answers, and for a
	 * pipeline run. A plain `string`: `@/lib/worker-update-outcomes.js` describes the
	 * words this build knows and leaves the rest to the lifecycle status. Optional, so
	 * a run from an older control plane still reads.
	 */
	maintenanceOutcome?: string | null;
	workItemId: string | null;
	workItemTitle: string | null;
	workItemUrl: string | null;
	prNumber: string | null;
	prTitle: string | null;
	/**
	 * URL of the pull request *this* run opened (ADR-004 §4, issue #398) — set
	 * only by a PR-producing phase (Implementation), and never cleared on retry
	 * since the PR outlives the attempt. Distinct from `prNumber`, which is the PR
	 * a run *acted on*. Null for every other phase and pre-existing rows.
	 */
	producedPrUrl: string | null;
	phase: string;
	/** The worker that executed this run; null for an unfederated run and pre-existing rows. */
	workerId: string | null;
	/**
	 * Display name of the worker machine that executed this run, resolved
	 * server-side by `runs.list` (issue #523) so the run list can name the machine
	 * without a second roster query. Null when the run recorded no worker and when
	 * the recorded worker's row no longer resolves — the list then shows no machine
	 * rather than a stale or invented one. Optional because `runs.getById` carries
	 * the richer {@link RunAttribution} instead.
	 *
	 * A **maintenance run is the exception**: the server falls back to the machine
	 * name that run recorded when it was asked (issue #971), so a run whose whole
	 * subject is a machine still names it after that machine has been retired. Nothing
	 * here reads that column directly — the fallback is resolved into this same field,
	 * so every surface that already renders a machine name keeps working unchanged.
	 */
	workerName?: string | null;
	/** The SWARM user owning `workerId`, denormalized at dispatch so it survives the worker row's removal. */
	workerUserId: string | null;
	/**
	 * Server-resolved display labels for `workerId`/`workerUserId` (issue #446);
	 * null when the run recorded no worker. Returned by `runs.getById` only — the
	 * runs list carries the raw ids without the identity lookup.
	 */
	attribution?: RunAttribution | null;
	engine: string | null;
	model: string | null;
	/** Explicitly requested reasoning level; null = CLI/model default (issue #180). */
	reasoning: string | null;
	status: string;
	/**
	 * Verdict a completed Review run submitted (`approve`/`request-changes`/
	 * `comment`, issue #218); null for non-review phases and pre-existing rows.
	 * Drives the verdict badge a completed Review row shows instead of "Completed".
	 */
	reviewVerdict: string | null;
	/**
	 * This Review run's slot in the review-verdict safety-cap ledger (1 = the
	 * initial review, then one slot per permitted re-review — `REVIEW_VERDICT_CAP`
	 * in `src/db/repositories/reviewVerdictsRepository.ts` is the ceiling,
	 * issue #235); null for non-Review phases, a Review run whose verdict wasn't
	 * ledgered, and pre-existing rows.
	 */
	reviewOrdinal: number | null;
	/**
	 * This Review run's automation outcome (issue #235) — currently only
	 * `manual-intervention-required`, set when this run submitted the last
	 * `request-changes` verdict the cap allows, so Respond-to-review stopped the
	 * automatic cycle instead of dispatching a further review. Null for every other
	 * outcome and pre-existing rows. Drives the "Manual action required" badge
	 * and run-detail callout (issue #242).
	 */
	reviewAutomationOutcome: string | null;
	/**
	 * The successful outcome a completed Resolve problem run's report named (issue
	 * #1462) — `resolved`, `already-resolved` or `handed-off` (the agent diagnosed the
	 * situation and a person must act). Null for every other phase, every failed
	 * attempt and pre-existing rows. `handed-off` drives the "Handed off" badge and
	 * the "A person needs to act" run-detail callout.
	 */
	resolveProblemOutcome?: string | null;
	/**
	 * Provider-neutral merge-automation outcome for a completed Review run's
	 * `approve` verdict (issue #278): one of `merged`/`not-ready`/
	 * `not-eligible`/`policy-blocked`/`unsupported`/`provider-error`/
	 * `retry-exhausted`/`provider-error-exhausted`/`queued`/`no-operator-credential`.
	 * `no-operator-credential` (issue #1249) is terminal: nobody SWARM knows produced
	 * the pull request, or that worker stores no credential to merge as. `provider-error` is
	 * transient since issue #923 — an attempt failed and a retry is scheduled — while
	 * `provider-error-exhausted` is the terminal "the forge kept failing". `queued`
	 * (issue #1114) is waiting too: another pull request in the repository holds the
	 * merge queue, and the message names it. Null
	 * when merge automation never ran (disabled, or the verdict wasn't an
	 * approval) and for pre-existing rows.
	 */
	reviewMergeOutcome: string | null;
	/** Human-readable detail for `reviewMergeOutcome`; null alongside it. */
	reviewMergeMessage: string | null;
	/**
	 * When this Review run's approval was superseded by the pull request's head
	 * moving after the review (issue #1079) — so the pass spent no review-cap slot
	 * and SWARM reviews the new head instead. Stored on the run row by the merge
	 * dispatch (issue #1080), so the runs list carries it without a ledger read.
	 * Null for every run that was not superseded, and for pre-existing rows.
	 */
	reviewSupersededAt: string | null;
	/**
	 * Whether this Review run's verdict is the last one SWARM will produce for its
	 * pull request without operator action (issue #1038) — the review-verdict
	 * allowance is spent, no operator grant is outstanding, and this run holds the
	 * highest submitted slot. Resolved server-side (`runs.getById`) because the
	 * ledger and `REVIEW_VERDICT_CAP` live in a DB-bound module this bundle cannot
	 * import. Null for every run the question does not apply to. `runs.list`
	 * resolves it too, for completed approving Review rows whose merge was refused
	 * (`not-eligible`, issue #1378) — one ledger read per pull request per page —
	 * and leaves it absent on every other list row.
	 */
	reviewCapSpent?: boolean | null;
	/**
	 * Whether an operator's extra review slot is granted on this run's pull request
	 * and nothing has spent it yet (issue #1040) — the window between "Force
	 * re-review" recording the grant and the review it pays for starting. The
	 * complement of `reviewCapSpent`, which goes false the instant a grant exists;
	 * resolved from the same server-side ledger read and null on the same terms, but
	 * absent on the list read model.
	 */
	reviewCapOverrideOutstanding?: boolean | null;
	/**
	 * Which of the two review bounds stopped this run's pull request (issue #1080):
	 * `verdict-cap` when every permitted counted verdict was submitted, or
	 * `superseded-bound` when its head moved out from under too many approvals.
	 * Resolved server-side from the same ledger read as `reviewCapSpent`, because
	 * `REVIEW_VERDICT_CAP` and `REVIEW_SUPERSEDED_CAP` live in a DB-bound module this
	 * bundle cannot import. Null while the pull request is not stopped as seen from
	 * this run. Resolved by `runs.list` for the same rows as `reviewCapSpent`
	 * (issue #1378), and absent on every other list row.
	 */
	reviewCapStop?: 'verdict-cap' | 'superseded-bound' | null;
	exitCode: number | null;
	timedOut: boolean;
	error: string | null;
	startedAt: string;
	completedAt: string | null;
	nextRetryAt: string | null;
	durationMs: number | null;
	usage: AgentUsage | null;
	jobPayload: unknown | null;
	/**
	 * Captured agent-session id kept on a resumable `deferred` run, so its pending
	 * retry can continue the CLI session rather than start fresh (issue #227).
	 * Non-null only while `deferred` and resumable — the server clears it for a
	 * non-resumable deferral and a terminal `failed` run (see the router's
	 * `hasResumableDeferredRun` guard). Mirrors the `agent_session_id` column.
	 */
	agentSessionId: string | null;
	/**
	 * The Tier 2 checkpoint this run was settled `checkpointed` with (issue #503) —
	 * the hand-off the stopped agent left in its worktree, persisted on the row so
	 * the detail page can show the recorded remainder without reading a (possibly
	 * remote) worker's filesystem. Null for every run that never handed off, and it
	 * survives an ordinary retry as the record of what the current attempt was
	 * seeded from. Mirrors the `checkpoint` column.
	 */
	checkpoint?: Checkpoint | null;
	/**
	 * How many times this run has already been continued from its checkpoint — the
	 * spent half of the bounded Tier 2 fallback. Deliberately *not* cleared by a
	 * retry (that would unbound the loop), only by "Reset & restart". Optional here
	 * because pre-#503 payloads carry no such field.
	 */
	continuationCount?: number;
	/**
	 * The project's checkpoint-continuation ceiling this run's `continuationCount`
	 * reads against — `pipeline.maxContinuations`, resolved server-side by
	 * `runs.getById` (issue #504) so the default never has to be re-declared here.
	 * Returned only for a run that carries a checkpoint; null otherwise, and for a
	 * project that no longer resolves, in which case the panel shows the spent count
	 * without a ceiling rather than a fabricated one.
	 */
	maxContinuations?: number | null;
	/**
	 * How many of this run's checkpoint continuations showed progress (issue
	 * #1256) — mirrors the `continuation_progress_count` column. Optional here
	 * because pre-#1256 payloads carry no such field.
	 */
	continuationProgressCount?: number;
	/**
	 * How many continuations in a row have ended without progress — the streak the
	 * `maxContinuationsWithoutProgress` stall limit reads against (issue #1256).
	 * Mirrors the `continuation_no_progress_streak` column; optional because
	 * pre-#1256 payloads carry no such field.
	 */
	continuationNoProgressStreak?: number;
	/**
	 * The project's no-progress stall limit this run's `continuationNoProgressStreak`
	 * reads against — `pipeline.maxContinuationsWithoutProgress`, resolved
	 * server-side by `runs.getById` (issue #1256) so the default never has to be
	 * re-declared here. Null exactly when `maxContinuations` is, in which case the
	 * panel shows the bare streak rather than a fabricated limit.
	 */
	maxContinuationsWithoutProgress?: number | null;
	/**
	 * Preservation/recovery state for failed or resumed runs.
	 */
	recovery?: {
		/** Optional since issue #567 — a recorded machine can stand alone (see below). */
		state?: 'preserved' | 'recovered' | 'blocked';
		/** Mirrors `BlockedRecoveryReason` (`src/worktree/reclaim.ts`); keep the unions in sync. */
		blockedReason?:
			| 'dirty'
			| 'unpushed'
			| 'live-leased'
			| 'missing-validation'
			| 'resumable-owner'
			| 'checkpoint-divergent';
		agentSessionId?: string | null;
		/** The machine holding this run's preserved checkout (issue #567). */
		preservedWorkerId?: string | null;
		/** The machine whose preserved checkout a "Reset & restart" discarded (issue #567). */
		abandonedWorkerId?: string | null;
		/** The machine whose late result settled this run (issue #1076). */
		lateResultAcceptedFromWorkerId?: string | null;
	} | null;
	/**
	 * Mirrors the server `RunPreservedWorker` (`src/api/routers/runs.ts`, issue
	 * #567): the machine that holds — or has had discarded — this run's preserved
	 * checkout, resolved server-side to a display label. Returned by `runs.getById`
	 * only; null when the run records neither.
	 */
	preservedWorker?: RunPreservedWorker | null;
	/**
	 * The machine whose late result settled this run after its transport was lost
	 * (issue #1076). Returned by `runs.getById` only; null for every other run.
	 */
	lateResultAccepted?: RunLateResultAccepted | null;
	/**
	 * Recorded cancellation origin (issue #308); null for a marker-only
	 * (external/unknown) cancellation, a run never cancelled, and every
	 * pre-existing row. Mirrors the `cancellation` column.
	 */
	cancellation?: CancellationOrigin | null;
	/**
	 * The accepted Terminate / Reset & restart request still outstanding against
	 * this run (issue #561), or null when there is none. Returned by
	 * `runs.getById` only — the runs list renders neither button, so it carries no
	 * such field; optional for exactly that reason.
	 */
	pendingRequest?: PendingRunRequest | null;
	/**
	 * Whether this `deferred` run still has an active dispatch that will fire the
	 * retry its `nextRetryAt` names (issue #1017). `false` means nothing is queued
	 * for it — the attempt behind that timestamp died and was reaped, so the run
	 * will not move until an operator moves it. `null`/absent for every other
	 * status, for a server that could not read the dispatch, and for the runs list,
	 * which `runs.getById` alone resolves this for.
	 */
	retryScheduled?: boolean | null;
	/** Evidence-based terminal diagnosis; null for ordinary and historical runs. */
	failureDiagnosis: FailureDiagnosis | null;
	/**
	 * The failed run this Resolve problem run is an attempt for (issue #1395), or a
	 * ticket attempt's anchor — the ticket's latest run (issue #1425) — the
	 * `runs.resolves_run_id` column. Null for every other run.
	 */
	resolvesRunId?: string | null;
	/**
	 * The Resolve problem attempts made on this run, newest first (issue #1395).
	 * Returned by `runs.getById` only.
	 */
	resolveProblemAttempts?: ResolveProblemAttempt[];
	/**
	 * The stuck ticket a ticket-targeted Resolve problem run is about (issue #1428),
	 * from its own stored job. Null for every other run; returned by `runs.getById`
	 * only.
	 */
	resolveProblemTicket?: ResolveProblemTicketSubject | null;
	/**
	 * A shared check failure report's base-branch repair (issue #1493), read from
	 * the episode its diagnosis names. Null for every other run and for a report
	 * that names no episode; returned by `runs.getById` only.
	 */
	sharedCheckRepair?: SharedCheckRepair | null;
}

/** Mirrors the server `ResolveProblemTicketSubject` (`src/api/routers/runs.ts`). */
export interface ResolveProblemTicketSubject {
	taskId: string;
	reason: 'stalled';
	/** ISO 8601 — when the ticket's slot opened. */
	slotOpenedAt: string;
}

/** Mirrors the server `ResolveProblemAttempt` (`src/db/repositories/runsRepository.ts`). */
export interface ResolveProblemAttempt {
	id: string;
	status: string;
	error: string | null;
	startedAt: string;
	completedAt: string | null;
}
