/**
 * Durable dispatch persistence (issue #284, ADR-002) — the state machine behind
 * every attempt to start or resume a pipeline phase. Mirrors the plain-function
 * shape of the other repositories (one `getDb()` per call, no class).
 *
 * Every lifecycle transition here is a *conditional* UPDATE (`WHERE state IN
 * (…) RETURNING`): the row's current state is the only arbiter, so two racing
 * actors — a wake-up job and a manual retry, a cancel and a slot release —
 * resolve to exactly one winner, and terminal states (`cancelled`, `completed`,
 * `failed`) can never be resurrected by a late wake-up. Orchestration (what to
 * enqueue, when to wake) lives in `src/dispatch/`; this module owns only the
 * durable record.
 */

import {
	type AnyColumn,
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	notInArray,
	or,
	type SQL,
	sql,
} from 'drizzle-orm';
import type { AgentCli } from '../../harness/agent-cli.js';
import { effectiveCapabilities } from '../../identity/worker.js';
import { isSessionLive } from '../../identity/worker-session.js';
import { BOARD_DRIVEN_PHASES } from '../../pm/pipeline.js';
import type { CancellationOrigin } from '../../queue/cancellation.js';
import type { SwarmJob } from '../../queue/jobs.js';
import type { TriggerPhase } from '../../triggers/types.js';
import { getDb } from '../client.js';
import { dispatches } from '../schema/dispatches.js';
import { runs } from '../schema/runs.js';
import { workerProjectEnrollments } from '../schema/workerProjectEnrollments.js';
import { workerSessions } from '../schema/workerSessions.js';
import { workers } from '../schema/workers.js';
import { closeSettledRunAttempts } from './runAttemptsRepository.js';
import {
	isPipelineRun,
	PIPELINE_RUN_KIND,
	type PipelineRunRow,
	RETRY_PENDING_RUN_STATUSES,
	UNSETTLED_RUN_STATUSES,
} from './runsRepository.js';

export type DispatchRow = typeof dispatches.$inferSelect;

/** Every lifecycle state a dispatch can hold. */
export type DispatchState =
	| 'pending'
	| 'leased'
	| 'running'
	| 'retry-scheduled'
	| 'cancelled'
	| 'completed'
	| 'failed';

/** Non-terminal states — exactly the set the partial unique run index covers. */
export const ACTIVE_DISPATCH_STATES = [
	'pending',
	'leased',
	'running',
	'retry-scheduled',
] as const satisfies readonly DispatchState[];

/**
 * States in which a worker is actually executing against the task's checkout —
 * the dispatch-side half of the worktree-lease liveness signal (issue #427).
 * `pending`/`retry-scheduled` are deliberately excluded: a queued attempt holds
 * no checkout, and counting it as an owner would just re-create the wedge the
 * liveness check exists to break.
 */
export const EXECUTING_DISPATCH_STATES = [
	'leased',
	'running',
] as const satisfies readonly DispatchState[];

/** States awaiting a wake-up — what the Queue API/UI shows. */
export const WAITING_DISPATCH_STATES = ['pending', 'retry-scheduled'] as const;

/** Why a non-terminal dispatch is waiting rather than running. */
export type DispatchWaitReason =
	| 'rate-limit'
	| 'agent-capacity'
	| 'timeout'
	| 'worker-shutdown'
	| 'delivery'
	| 'worktree-exists'
	| 'stalled'
	/**
	 * The machine this attempt ran on could not obtain the commit its checkout has to
	 * be detached at (issue #1018). A wait on *routing* rather than on time: the retry
	 * is scheduled at the ordinary floor, and the dispatch gate prefers a machine that
	 * has not already failed to get the commit
	 * (`runs.recovery.commitUnavailableWorkerIds`).
	 */
	| 'commit-unavailable'
	/**
	 * An SCM or PM provider answered a call the phase made with a server error (issue
	 * #1274) — its own passing outage. A timed wait on the ordinary retry floor and
	 * budget; nothing promotes it early.
	 */
	| 'provider-unavailable'
	/**
	 * The attempt's worker lost its transport session and did not return within the
	 * grace, so the control plane settled the run from that signal (issue #859) and
	 * retries it automatically after the delay `../../worker/automatic-retry-policy.ts`
	 * declares (issue #1075). A timed wait: a worker connecting does not promote it,
	 * and the dispatch gate prefers a machine other than the one that was lost
	 * (`runs.recovery.transportLostWorkerIds`).
	 */
	| 'transport-lost'
	/**
	 * The attempt's agent CLI reported it is not logged in, so the run is retried
	 * automatically after the delay `../../worker/automatic-retry-policy.ts` declares
	 * (issue #1502) instead of failing. A short timed wait: the real wait for the login
	 * happens in the dispatch gate once it is due (`worker-cli-logged-out`), which
	 * routes the retry to another eligible machine or holds it for the logged-out one.
	 */
	| 'cli-login-retry'
	/**
	 * The `transport-lost` retry's orphaned attempt came back and reported a late
	 * success while the retry was still waiting (issue #1076), so the dispatch was
	 * made due at once carrying that result, and runs only to settle the run with it.
	 */
	| 'late-result'
	/**
	 * The run failed terminally while holding preserved work, and gets one automatic
	 * retry after the project's cool-down (issue #1257, `PRESERVED_WORK_RETRY_POLICY`
	 * in `../../worker/automatic-retry-policy.ts`). A timed wait, pinned like any
	 * continuation to the machine holding that work; a manual Retry now or Reset
	 * replaces it.
	 */
	| 'preserved-work-retry'
	/**
	 * A token-free wait on **CI**: merge automation retrying a pull request that is
	 * not ready to merge yet, and the review gate re-checking a head whose checks
	 * are still running or not registered yet. Narrowed to that meaning by issue
	 * #1087 — every other token-free re-check used to record it too, so the Queue
	 * told an operator to look at CI for a run that was waiting on something else.
	 * One exception predates that and remains: merge automation's retry of a
	 * `provider-error` merge (issue #923) is scheduled through the same
	 * `scheduleMergeRetry` and so records `recheck` too, although it waits on the
	 * forge rather than on CI.
	 *
	 * Merge automation's retry pinned to a head is woken early when that head's
	 * checks complete green (issue #1173, `promoteMergeChecksWaits`); the timer
	 * stays underneath it as the fallback.
	 */
	| 'recheck'
	/**
	 * The dependency gate deferred the phase because its work item is `blocked by`
	 * an unfinished prerequisite (issues #330, #889). Its `last_error` is the
	 * gate's own "must be done first" message; the blockers the Queue names come
	 * from the job payload's structured `dependencyBlockers` (issue #1087).
	 *
	 * Woken early when a blocker in the same project becomes done — merge
	 * automation merging a pull request, or a card re-read in `done` (issue #1173,
	 * `promoteDependencyWaits`); the re-check timer stays underneath it as the
	 * fallback.
	 */
	| 'dependency'
	/**
	 * A continuation found this pull request head's review slot genuinely held by
	 * another dispatch, and waits out the holder's lease rather than failing
	 * (`deferHeldDispatchClaim`, `../../worker/consumer.ts`, issue #1087).
	 */
	| 'review-claim'
	/**
	 * A coalesced re-check waiting for the source-control provider to compute a
	 * pull request's mergeability — the review gate's and Resolve-conflicts' wait on
	 * `mergeable: null` (issue #1087).
	 */
	| 'mergeability'
	/**
	 * A coalesced re-check retrying a read that never answered — the provider threw,
	 * or SWARM's own run-history lookup did (the review gate's `read-failed` budget,
	 * and Resolve-conflicts' unresolved ownership; issue #1087).
	 */
	| 'read-failed'
	/**
	 * No eligible worker could take the dispatch (issue #339's federated gate)
	 * because none is *available*: some worker cleared every structural check and
	 * is merely busy or offline, so time alone clears the wait. Narrowed to that
	 * meaning by issue #607 — it keeps the value the rows already carry, and the
	 * refusals a human must clear moved to `worker-authorization`.
	 */
	| 'worker-eligibility'
	/**
	 * The same gate refused for a reason **only a human can clear** (issue #607):
	 * no approved enrollment, no sharing consent, or no worker declaring/allowed
	 * the phase or CLI this project configures. Distinct from
	 * `worker-eligibility` because no machine connecting or freeing capacity can
	 * change the verdict — which is what the Queue shows an operator, and what a
	 * wake-up policy keys on. Same cadence, attempt counter, and budget as the
	 * availability wait.
	 */
	| 'worker-authorization'
	/**
	 * The same gate refused because every candidate machine has **hit its usage
	 * limit** on the CLIs this phase is configured for (issue #988, over issue
	 * #981's cool-down record). Split out of `worker-eligibility` so the Queue can
	 * say *why* the machines are unavailable: nothing is wrong with the fleet, and
	 * no human action shortens the wait — each machine's own allowance refills at
	 * the instant its record names.
	 *
	 * Still an **availability** wait, and promoted like one: the refusal is an
	 * aggregate over every candidate, so a machine that enrolls, connects, or frees
	 * capacity while the cooling ones sit out genuinely can clear it. That is the
	 * one thing that distinguishes it from `worker-authorization`, which no
	 * connecting machine can clear at all. Same cadence, attempt counter, and
	 * budget as both.
	 */
	| 'worker-rate-limited'
	/**
	 * The same gate refused because every candidate machine that could run the
	 * phase has its CLI **logged out** (issue #1500, `cli-logged-out`): a real run
	 * there reported the CLI is not authenticated. Split out of `worker-eligibility`
	 * so the Queue says the wait is for a login, not for a capable machine — the
	 * fleet is enrolled and capable, a human just has to log that CLI in on that host.
	 *
	 * **Unbounded**, like `preserved-worker`: the re-checks are token-free, the
	 * refusal message names the machine and the CLI and what ends the wait, and the
	 * work must wait for the login rather than fail. Promoted like an availability
	 * wait, since another machine connecting — or the record's release — clears it.
	 */
	| 'worker-cli-logged-out'
	/**
	 * The same gate refused a **Resolve problem** dispatch on its owner-privilege
	 * rule (issue #1419): no permitted worker is owned by a project administrator of
	 * the project or an installation administrator, or the installation-admin-owned
	 * worker it prefers is connected but has no free slot and is being waited for.
	 * Split out of `worker-eligibility` so the Queue says *which* workers it waits
	 * for, since a free member-owned machine does not end it.
	 *
	 * Promoted like an availability wait: a qualifying machine enrolling, connecting
	 * or freeing a slot is exactly what clears it. A role grant is picked up by the
	 * next timed re-check. Same cadence, attempt counter, and budget as the rest.
	 */
	| 'admin-worker'
	/**
	 * A continuation is waiting for the one machine that holds its preserved
	 * checkout (issue #567). Distinct from `worker-eligibility` on purpose: that
	 * reason means "no capable worker", while this one means the capable workers
	 * are irrelevant — only the recorded machine can continue this run. The one
	 * waiting reason with no budget behind it.
	 */
	| 'preserved-worker'
	/**
	 * A **later phase of a task whose earlier phase has not settled** (issues #759
	 * and #761). The two board-driven phases deliberately share one `taskId` —
	 * Planning and Implementation work in the same `task-<id>` checkout on the same
	 * branch (issue #498, ai/RULES.md §2) — so "Planning finished, the card moved to
	 * ToDo" arrives while Planning may still be in flight. Such a dispatch holds no
	 * checkout, consumes no attempt budget, and is woken when the holding phase
	 * settles rather than by a timer.
	 *
	 * Two holds settle under this one reason. #759's is a phase *executing* against
	 * the shared checkout ({@link findExecutingDispatchForTask}), which any phase
	 * waits behind. #761's is a Planning dispatch that is merely *queued*
	 * ({@link findActivePlanningDispatchForTask}), which only **Implementation**
	 * waits behind — so it cannot run without the plan it was dispatched to consume.
	 * That second hold is one-directional by design: Planning never waits on a
	 * queued Implementation, so no pair of dispatches can defer to each other.
	 *
	 * Distinct from two neighbours on purpose. `worktree-exists` is a *failed*
	 * provision retrying on a timer; this one never provisioned. And the
	 * `skipped-duplicate` **outcome** is the other half of the same collision — the
	 * *same* phase arriving twice — which stays terminal, so an operator can tell a
	 * dropped redelivery from a sequenced phase.
	 */
	| 'task-in-flight'
	/**
	 * A **branch-writing phase behind another one executing against the same pull
	 * request** (issue #850). What contends here is the PR's *head branch*, not a
	 * checkout: Respond-to-review, Respond-to-CI and Resolve-conflicts each commit
	 * and push to it, and they deliberately carry distinct suffixed task ids
	 * (`<pr>-respond`, `<pr>-conflicts`, `<pr>-ci`) so they can run alongside a
	 * Review — which is exactly why `task-in-flight` cannot see the collision. Two
	 * of them at once meant the second one's push could not fast-forward and its
	 * whole agent run was discarded (~18 minutes, live on `rover#101`).
	 *
	 * Only the three writing phases wait under this reason, and only behind an
	 * *executing* writer ({@link findExecutingWritingDispatchForPullRequest}); a
	 * deferred one lands back in `pending`, which that read does not count, so no
	 * pair of dispatches can defer to each other. A **Review** neither holds the
	 * pull request nor waits for it: it is pinned to a head SHA, so a deferred
	 * Review would wake and review the wrong commit, and it is dropped as the
	 * `skipped-pr-in-flight` outcome instead.
	 *
	 * Distinct from `task-in-flight` on purpose, and the copy must stay distinct
	 * too: the two phases hold *different* checkouts, so "waiting for that checkout
	 * to free" would be a lie about what this dispatch is waiting for.
	 */
	| 'pr-in-flight'
	/**
	 * A **merge-automation dispatch waiting for its turn on its repository's merge
	 * queue** (issue #1114): an earlier live merge dispatch for the same
	 * `(project, repository)` holds the queue, and only one runs the staleness check
	 * → update → fresh CI → merge critical section at a time
	 * ({@link listActiveMergeDispatchesForRepository}). Woken by that holder settling
	 * (`promoteMergeQueueWaits`, `../../dispatch/dispatcher.ts`), and re-checked on a
	 * timer underneath. Spends none of the merge's retry budget — the attempt counter
	 * is left where it was. Its `last_error` names the pull request ahead and how
	 * long it has held the queue.
	 */
	| 'merge-queue'
	/**
	 * A **new ticket's start refused by its repository's WIP limit** (issue #1185):
	 * the repository already has `wipLimit` tickets in flight (`wip_slots`), so this
	 * Planning — or Implementation of a ticket that never ran Planning — waits for one
	 * of them to finish. An event-woken pre-run wait like `task-in-flight`: it holds
	 * no checkout, spends no attempt budget, and is woken by a slot being released
	 * (`promoteWipWaits`, `../../dispatch/wip-limit.ts`) or by the reconciler, never
	 * by the timed republish. The one board-driven wait that records `repository` on
	 * the row, since promotion is keyed on it. Its run row's reason names the holders.
	 */
	| 'wip-limit'
	| 'manual-retry'
	| 'recovered';

/**
 * The phases that commit and push to a pull request's head branch — the only
 * ones that can contend for it (issue #850). `review` is absent deliberately:
 * it checks the head out detached and read-only, so it never holds the PR and
 * nothing ever waits behind it. `merge-automation` is absent for the reason it
 * is absent from {@link findExecutingDispatchForTask}: it provisions nothing.
 */
export const BRANCH_WRITING_PHASES = [
	'respond-to-review',
	'respond-to-ci',
	'resolve-conflicts',
] as const satisfies readonly TriggerPhase[];

/**
 * What a dispatch runs: a pipeline phase, or one of the two agent-less
 * executors — merge-automation (issue #292) and worker-update (issue #972) —
 * the dispatch kinds that never provision a worktree or spawn an agent CLI.
 *
 * Neither is a {@link TriggerPhase}, which is what keeps them out of worker
 * demand with no edit of their own: `pool-demand.ts` resolves a row's phase
 * through `ALL_TRIGGER_PHASES.find(...)`, so a row naming one of these answers
 * `undefined` and is never turned into demand on the worker pool.
 */
export type DispatchPhase = TriggerPhase | 'merge-automation' | 'worker-update';

/**
 * Terminal detail for a `completed` dispatch. The `merge-*` values (and
 * `merged`) settle merge-automation dispatches (issue #292): every functional
 * refusal the provider reports is a normal, visible completion. Since issue
 * #923 the merge executor never marks a dispatch `failed` at all — a provider
 * error is retried on the same bounded budget `not-ready` uses, and a spent
 * budget completes as `merge-retry-exhausted` with the reason recorded on the
 * Review run. (A merge dispatch can still be failed from *outside* that
 * executor, by the worker's unknown-project/unknown-repository guard.)
 *
 * `skipped-not-eligible` is the one eligibility outcome: the dispatch resolved a
 * phase, but the work item is not opted into automation (it lacks the project's
 * `pipeline.automationLabel` — issue #131). The worker-authorization gate will
 * settle through the same value with its own reason (issue #339).
 *
 * `skipped-duplicate` is narrower than it reads and deliberately so (issue #759):
 * the **same** phase of a task that is already executing that phase — a repeated
 * delivery. A *different* phase of the same task is the pipeline advancing through
 * one shared checkout, and waits as `task-in-flight` instead of settling here.
 *
 * `skipped-pr-in-flight` is just as narrow (issue #850): a **Review** dropped
 * because a writing phase of the same pull request is executing and about to
 * replace the head it is pinned to. It is not a duplicate — no other Review ran —
 * and not an eligibility refusal; the writer's own follow-up covers the new head,
 * and the dropped Review hands back its dedup claim and its verdict reservation so
 * it spends no ledger slot.
 */
export type DispatchOutcome =
	| 'phase-succeeded'
	| 'no-trigger'
	| 'skipped-duplicate'
	| 'skipped-not-eligible'
	| 'skipped-pr-in-flight'
	| 'superseded'
	| 'merged'
	| 'merge-not-eligible'
	| 'merge-policy-blocked'
	| 'merge-unsupported'
	| 'merge-retry-exhausted'
	/**
	 * Merge automation found no operator to merge as (issue #1249): no registered
	 * worker is recorded as having produced the pull request, or that worker holds no
	 * credential for the project's SCM provider. The reason is on the Review run.
	 */
	| 'merge-no-operator'
	/**
	 * The `worker-update` frame reached the machine (issue #972). The dispatch's
	 * whole job is the delivery, so this is where it ends: what the daemon makes
	 * of the request is answered on its own report route and lands on the
	 * `runs` row the request created (issue #971).
	 */
	| 'worker-update-pushed';

export interface CreateDispatchInput {
	projectId: string;
	jobPayload: SwarmJob;
	/** Stable idempotency identity; a conflict returns the existing row instead of inserting. */
	dedupKey?: string;
	coalesceKey?: string;
	priority?: number;
	source: 'webhook' | 'synthetic' | 'recheck' | 'manual' | 'recovered' | 'adopted';
	waitReason?: DispatchWaitReason;
	availableAt?: Date;
	runId?: string;
	taskId?: string;
	phase?: DispatchPhase;
	attempt?: number;
	/**
	 * `leased` is used only when adopting a legacy in-flight job at dequeue;
	 * `retry-scheduled` only by the startup backfill of orphaned deferred runs.
	 */
	state?: Extract<DispatchState, 'pending' | 'leased' | 'retry-scheduled'>;
	leaseOwner?: string;
	leaseExpiresAt?: Date;
}

/**
 * The executor the transaction-scoped writers here take, so `workersRepository`
 * can create a worker-update dispatch inside the same transaction that writes
 * the `workers` row and its run (issue #972) — a request with no dispatch is a
 * request nothing will ever deliver.
 *
 * The spirit of `RunWriteExecutor` (`./runsRepository.ts`), widened to cover
 * every statement these writers issue: `createDispatch` re-reads on a dedup
 * conflict (`select`) as well as inserting, and
 * {@link supersedeWorkerUpdateDispatches} updates.
 */
type DispatchWriteExecutor = Pick<ReturnType<typeof getDb>, 'insert' | 'select' | 'update'>;

/**
 * Insert a dispatch, deduplicating on `dedupKey`: a conflict leaves the
 * existing row untouched and returns it with `created: false`, so a redelivered
 * webhook or a crash-retried synthetic enqueue can never mint a second
 * dispatch. A `runId` conflict (the partial unique active-run index) throws —
 * callers treat that as "a retry for this run is already in flight".
 * {@link bindDispatchToRun} is the claim-side counterpart, for a dispatch taking
 * over a run row it was not created with.
 */
export async function createDispatch(
	input: CreateDispatchInput,
	db: DispatchWriteExecutor = getDb(),
): Promise<{ dispatch: DispatchRow; created: boolean }> {
	const inserted = await db
		.insert(dispatches)
		.values({
			projectId: input.projectId,
			jobPayload: input.jobPayload,
			dedupKey: input.dedupKey,
			coalesceKey: input.coalesceKey,
			priority: input.priority ?? 0,
			source: input.source,
			waitReason: input.waitReason,
			availableAt: input.availableAt ?? new Date(),
			runId: input.runId,
			taskId: input.taskId,
			phase: input.phase,
			attempt: input.attempt ?? 0,
			state: input.state ?? 'pending',
			leaseOwner: input.leaseOwner,
			leaseExpiresAt: input.leaseExpiresAt,
		})
		.onConflictDoNothing({ target: dispatches.dedupKey })
		.returning();
	if (inserted[0]) return { dispatch: inserted[0], created: true };
	// Dedup conflict — dedupKey is necessarily set (nothing else conflicts on
	// this path) and the prior row for it exists.
	const existing = await db
		.select()
		.from(dispatches)
		.where(eq(dispatches.dedupKey, input.dedupKey ?? ''))
		.limit(1);
	if (!existing[0]) throw new Error('Dispatch dedup conflict but no existing row found');
	return { dispatch: existing[0], created: false };
}

/**
 * The dispatch a dedup key already names, in whatever state — the *look before you
 * insert* half {@link createDispatch}'s `ON CONFLICT DO NOTHING` cannot serve on its
 * own, because that clause covers the `dedup_key` index alone: a row that would also
 * violate `uq_dispatches_active_run` raises rather than dedupes, and which of the two
 * Postgres reports is not something a caller may rely on. A writer that can be handed
 * a `runId` whose dispatch already exists (adopting a pre-#972 update request,
 * `./workersRepository.ts`) therefore asks first.
 */
export async function findDispatchByDedupKey(
	dedupKey: string,
	db: DispatchWriteExecutor = getDb(),
): Promise<DispatchRow | undefined> {
	const rows = await db.select().from(dispatches).where(eq(dispatches.dedupKey, dedupKey)).limit(1);
	return rows[0];
}

/** A non-terminal dispatch named by its dedup key ({@link listActiveDispatchesByDedupKeys}). */
export interface ActiveDedupDispatch {
	dedupKey: string;
	createdAt: Date;
}

/**
 * The non-terminal dispatches holding any of `dedupKeys` — the WIP panel's read of
 * which Resolve problem attempts are queued for its waiting holders (issue #1428).
 * `dedup_key` is unique, so this returns at most one row per key. An empty list is
 * answered without a query.
 */
export async function listActiveDispatchesByDedupKeys(
	dedupKeys: readonly string[],
): Promise<ActiveDedupDispatch[]> {
	if (dedupKeys.length === 0) return [];
	const rows = await getDb()
		.select({ dedupKey: dispatches.dedupKey, createdAt: dispatches.createdAt })
		.from(dispatches)
		.where(
			and(
				inArray(dispatches.dedupKey, [...dedupKeys]),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
			),
		);
	return rows.flatMap((row) =>
		row.dedupKey === null ? [] : [{ dedupKey: row.dedupKey, createdAt: row.createdAt }],
	);
}

/**
 * Atomically claim a dispatch for execution: `pending`/`retry-scheduled` →
 * `leased`. Re-claiming a lease this owner already holds succeeds (a BullMQ
 * infra retry of the same job must not dead-end its own dispatch). Returns the
 * claimed row, or `null` when the dispatch is terminal, already running, or
 * held by another owner — the caller skips the wake-up as superseded.
 */
export async function claimDispatch(
	id: string,
	owner: string,
	leaseMs: number,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'leased',
			leaseOwner: owner,
			leaseExpiresAt: new Date(now.getTime() + leaseMs),
			waitReason: null,
			selectedWorkerId: sql`CASE WHEN ${dispatches.state} IN ('pending', 'retry-scheduled') THEN NULL ELSE ${dispatches.selectedWorkerId} END`,
			workerSessionId: sql`CASE WHEN ${dispatches.state} IN ('pending', 'retry-scheduled') THEN NULL ELSE ${dispatches.workerSessionId} END`,
			workerFencingToken: sql`CASE WHEN ${dispatches.state} IN ('pending', 'retry-scheduled') THEN NULL ELSE ${dispatches.workerFencingToken} END`,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.id, id),
				sql`(${dispatches.state} IN ('pending', 'retry-scheduled') OR (${dispatches.state} = 'leased' AND ${dispatches.leaseOwner} = ${owner}))`,
			),
		)
		.returning();
	return rows[0] ?? null;
}

/**
 * What a claim resolved the trigger to — one shape for both writers below, so the
 * columns they normalize cannot drift apart.
 */
export interface DispatchResolution {
	/**
	 * The task the dispatch works on — `null` for a Resolve problem dispatch (issue
	 * #1395), which is deliberately never task-keyed: it holds no checkout and is not
	 * work on its failed run's task, so no task-keyed guard (the in-flight hold, the
	 * worktree lease gate, item liveness) may see it as that task's attempt.
	 */
	taskId: string | null;
	phase: TriggerPhase;
	/**
	 * The pull request this phase acts on, keyed as the PR-scoped hold reads it
	 * (issue #850). Absent for a board-driven phase, which acts on a card.
	 */
	pullRequest?: { repository: string; prNumber: string };
}

/**
 * Mark a claimed dispatch `running` against its run row, renewing the lease to
 * cover the phase's effective wall-clock timeout (plus the caller's margin) so
 * a live run is never reclaimed mid-flight.
 *
 * It re-writes the resolution columns {@link recordDispatchResolution} already
 * wrote, deliberately: that write is best-effort (a DB hiccup is logged and the
 * phase continues), and a row missing them is invisible to the guards keyed on
 * them — so writing them again here narrows that blind spot to the gap before the
 * run starts.
 */
export async function markDispatchRunning(
	id: string,
	runId: string | undefined,
	leaseUntil: Date,
	resolution: DispatchResolution,
): Promise<boolean> {
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'running',
			runId,
			taskId: resolution.taskId,
			phase: resolution.phase,
			repository: resolution.pullRequest?.repository,
			prNumber: resolution.pullRequest?.prNumber,
			leaseExpiresAt: leaseUntil,
			updatedAt: new Date(),
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning({ id: dispatches.id });
	return rows.length > 0;
}

/**
 * Whether a write failed on a unique index. Drizzle wraps the driver error as
 * `Failed query: …`, so the Postgres `23505` code can sit on the error itself or
 * on its `cause`.
 */
function isUniqueViolation(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return false;
	if ((err as { code?: string }).code === '23505') return true;
	const cause = (err as { cause?: unknown }).cause;
	return (
		typeof cause === 'object' && cause !== null && (cause as { code?: string }).code === '23505'
	);
}

/**
 * Bind a claimed dispatch to the run row it is about to take over, **before
 * anything is written to that row** (issue #1102). The partial unique
 * `uq_dispatches_active_run` index is the arbiter: when another active dispatch
 * still owns the run — a `retry-scheduled` retry of an earlier review, say — the
 * update raises, and this answers `false` so the caller leaves the run alone and
 * records its attempt on a fresh row instead of overwriting the owner's status,
 * error, worker and payload. The update writes only `run_id`, so that index is the
 * only unique constraint it can violate.
 *
 * Also `false` when this dispatch is no longer a `leased`/`running` claim;
 * {@link markDispatchRunning} then refuses it the same way.
 */
export async function bindDispatchToRun(id: string, runId: string): Promise<boolean> {
	try {
		const rows = await getDb()
			.update(dispatches)
			.set({ runId, updatedAt: new Date() })
			.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
			.returning({ id: dispatches.id });
		return rows.length > 0;
	} catch (err) {
		if (isUniqueViolation(err)) return false;
		throw err;
	}
}

/**
 * Re-rank a claimed dispatch (issue #1191): write its queue `priority`, the column
 * every claim-ordering read sorts by. Conditional on the row still being this
 * process's `leased` claim, so it never touches a row another actor holds or has
 * already settled — a pending or terminal row is left exactly as it is. Every later
 * wait, defer and promotion of the dispatch then orders it at the new rank, since
 * none of them rewrites the column. Returns whether the row was updated.
 */
export async function rankDispatch(id: string, priority: number): Promise<boolean> {
	const rows = await getDb()
		.update(dispatches)
		.set({ priority, updatedAt: new Date() })
		.where(and(eq(dispatches.id, id), eq(dispatches.state, 'leased')))
		.returning({ id: dispatches.id });
	return rows.length > 0;
}

/**
 * Record what the trigger resolved on a claimed dispatch (before a run row
 * exists): the task and phase the Queue UI names a waiting dispatch by, plus the
 * pull request the PR-scoped hold is keyed on (issue #850).
 */
export async function recordDispatchResolution(
	id: string,
	resolution: DispatchResolution,
): Promise<void> {
	await getDb()
		.update(dispatches)
		.set({
			taskId: resolution.taskId,
			phase: resolution.phase,
			repository: resolution.pullRequest?.repository,
			prNumber: resolution.pullRequest?.prNumber,
			updatedAt: new Date(),
		})
		.where(eq(dispatches.id, id));
}

export type WorkerDispatchClaimRefusal =
	| 'not-claimable'
	| 'wrong-worker-host'
	| 'worker-unavailable'
	| 'missing-enrollment'
	| 'missing-consent'
	| 'worker-draining'
	| 'missing-cli-capability';

export type WorkerDispatchClaimResult =
	| { claimed: true; dispatch: DispatchRow }
	| { claimed: false; reason: WorkerDispatchClaimRefusal };

export interface ClaimWorkerForDispatchInput {
	dispatchId: string;
	dispatchLeaseOwner: string;
	projectId: string;
	selectedWorkerId: string;
	executionWorkerId: string;
	workerSessionId: string;
	workerFencingToken: number;
	cli: AgentCli;
	heartbeatTtlMs: number;
	/**
	 * Whether a successful claim counts as this worker's turn in the project's
	 * "Shuffle workers" rotation (issue #1416) — stamping the enrollment's
	 * `last_dispatched_at`. Defaults to `true`; the caller passes `false` for a
	 * continuation pinned to the machine holding its preserved checkout, which
	 * resumes work rather than taking a new task.
	 */
	countsAsRotationTurn?: boolean;
}

function dispatchClaimRefusal(
	dispatch: DispatchRow | undefined,
	input: ClaimWorkerForDispatchInput,
): WorkerDispatchClaimRefusal | undefined {
	if (!dispatch) return 'not-claimable';
	if (dispatch.state !== 'leased') return 'not-claimable';
	if (dispatch.leaseOwner !== input.dispatchLeaseOwner) return 'not-claimable';
	if (dispatch.projectId !== input.projectId) return 'not-claimable';
	return undefined;
}

function sessionClaimRefusal(
	session: typeof workerSessions.$inferSelect | undefined,
	input: ClaimWorkerForDispatchInput,
	now: Date,
): WorkerDispatchClaimRefusal | undefined {
	if (!session) return 'worker-unavailable';
	if (session.workerId !== input.selectedWorkerId) return 'worker-unavailable';
	if (session.fencingToken !== input.workerFencingToken) return 'worker-unavailable';
	if (session.released) return 'worker-unavailable';
	if (!isSessionLive(session.lastHeartbeatAt, input.heartbeatTtlMs, now)) {
		return 'worker-unavailable';
	}
	return undefined;
}

/**
 * Re-checks, under the session-row lock, the structural signals the gate observed
 * a moment earlier — closing the observe-then-execute race.
 *
 * Deliberately **not** re-checking the worker's declared `supportedPhases` (issue
 * #467), even though the gate does: the claim input carries a `cli`, not a phase,
 * and the only way the phase set changes mid-flight is a daemon re-handshaking as
 * the *other* worker program (in-process ↔ DB-free) inside that window. If that
 * ever happens the DB-free worker's own unsupported-phase gate
 * (`SUPPORTED_DB_FREE_PHASES`, `src/transport/assignment-execution.ts`) refuses the
 * assignment — the pre-#467 symptom, not a worse one. Widening the claim to carry
 * a phase is the fix if that race is ever observed; it is not worth the surface
 * today.
 */
function eligibilityClaimRefusal(
	worker: typeof workers.$inferSelect | undefined,
	enrollment: typeof workerProjectEnrollments.$inferSelect | undefined,
	cli: AgentCli,
): WorkerDispatchClaimRefusal | undefined {
	if (!worker || !enrollment || enrollment.status !== 'active') return 'missing-enrollment';
	if (!enrollment.sharingConsent) return 'missing-consent';
	// The exact opposite case to the `supportedPhases` note above, and the reason
	// this re-check exists at all (issue #919): a phase set changes only through a
	// re-handshake, while a drain is a value a human flips *while* dispatches are
	// being selected. The `workers` row is taken FOR UPDATE by the caller, so the
	// drain write and this claim are totally ordered — either the drain commits
	// first and the claim is refused, or the claim commits first and the drain
	// applies from the next dispatch. An assignment already in flight is never
	// disturbed either way.
	if (worker.drainingSince) return 'worker-draining';
	// The row's `capabilities` column is only the daemon's last probe; the gate this
	// re-checks routes on the *effective* set an owner's declaration resolves to
	// (issue #783), so this must resolve it the same way rather than read the column.
	if (!effectiveCapabilities(worker).includes(cli) || !enrollment.allowedClis.includes(cli)) {
		return 'missing-cli-capability';
	}
	return undefined;
}

/**
 * Whether a worker's active-run count meets or exceeds its share of this project
 * (`concurrencyAllocation`, always a positive integer — issue #480). A missing
 * enrollment is refused earlier by {@link eligibilityClaimRefusal}, so it cannot
 * exceed anything here.
 */
function workerAllocationExceeded(
	enrollment: typeof workerProjectEnrollments.$inferSelect | undefined,
	activeRuns: number,
): boolean {
	return enrollment !== undefined && activeRuns >= enrollment.concurrencyAllocation;
}

/**
 * Bind a leased dispatch to the selected worker's authenticated live session and
 * atomically reserve one of the worker's `concurrencyAllocation` slots in the
 * project — the only job-level bound there is (issue #1190). The worker-session row is the
 * serialization lock: every claim for the same worker queues behind it, so the
 * active-claim count and insert/update form one capacity decision.
 */
export async function claimWorkerForDispatch(
	input: ClaimWorkerForDispatchInput,
): Promise<WorkerDispatchClaimResult> {
	if (input.selectedWorkerId !== input.executionWorkerId) {
		return { claimed: false, reason: 'wrong-worker-host' };
	}

	return getDb().transaction(async (tx) => {
		const now = new Date();
		const [dispatch] = await tx
			.select()
			.from(dispatches)
			.where(eq(dispatches.id, input.dispatchId))
			.for('update')
			.limit(1);
		const dispatchRefusal = dispatchClaimRefusal(dispatch, input);
		if (dispatchRefusal) return { claimed: false, reason: dispatchRefusal };

		const [session] = await tx
			.select()
			.from(workerSessions)
			.where(eq(workerSessions.id, input.workerSessionId))
			.for('update')
			.limit(1);
		const sessionRefusal = sessionClaimRefusal(session, input, now);
		if (sessionRefusal) return { claimed: false, reason: sessionRefusal };

		// FOR UPDATE rather than a plain read (issue #919): a drain write and this
		// claim must serialize on the worker row, so the drain re-check below can
		// never observe a half-state. Lock order stays acyclic — this transaction
		// takes dispatches → worker_sessions → workers → enrollments (no `projects`
		// lock since the project-wide job cap went, issue #1190 — the per-repository
		// WIP limit takes its own in `reserveWipSlot`), and
		// the only other `workers`-locking writers (`updateWorkerCapabilities`,
		// `setWorkerDeclaredCapabilities`) take `workers` first and never lock an
		// enrollment.
		const [worker] = await tx
			.select()
			.from(workers)
			.where(eq(workers.id, input.selectedWorkerId))
			.for('update')
			.limit(1);
		const [enrollment] = await tx
			.select()
			.from(workerProjectEnrollments)
			.where(
				and(
					eq(workerProjectEnrollments.workerId, input.selectedWorkerId),
					eq(workerProjectEnrollments.projectId, input.projectId),
				),
			)
			.for('update')
			.limit(1);
		const eligibilityRefusal = eligibilityClaimRefusal(worker, enrollment, input.cli);
		if (eligibilityRefusal) return { claimed: false, reason: eligibilityRefusal };

		const [workerCapacity] = await tx
			.select({ activeRuns: sql<number>`count(*)::int` })
			.from(dispatches)
			.where(
				and(
					eq(dispatches.projectId, input.projectId),
					eq(dispatches.selectedWorkerId, input.selectedWorkerId),
					ne(dispatches.id, input.dispatchId),
					inArray(dispatches.state, ['leased', 'running']),
					gt(dispatches.leaseExpiresAt, now),
				),
			);
		if (workerAllocationExceeded(enrollment, workerCapacity?.activeRuns ?? 0)) {
			return { claimed: false, reason: 'worker-unavailable' };
		}

		const [claimed] = await tx
			.update(dispatches)
			.set({
				selectedWorkerId: input.selectedWorkerId,
				workerSessionId: input.workerSessionId,
				workerFencingToken: input.workerFencingToken,
				updatedAt: now,
			})
			.where(
				and(
					eq(dispatches.id, input.dispatchId),
					eq(dispatches.state, 'leased'),
					eq(dispatches.leaseOwner, input.dispatchLeaseOwner),
				),
			)
			.returning();
		// The rotation's record (issue #1416): when this worker last took a phase run
		// for the project. Written on every claim whatever the project's
		// `pipeline.shuffleWorkers` says, so turning shuffle on starts from real
		// history; with it off nothing reads the column. The enrollment row is already
		// held FOR UPDATE above, so this adds no lock. `updatedAt` is restated to
		// suppress its `$onUpdate`: a routine dispatch is not an enrollment edit.
		if (claimed && enrollment && input.countsAsRotationTurn !== false) {
			await tx
				.update(workerProjectEnrollments)
				.set({ lastDispatchedAt: now, updatedAt: enrollment.updatedAt })
				.where(eq(workerProjectEnrollments.id, enrollment.id));
		}
		return { claimed: true, dispatch: claimed as DispatchRow };
	});
}

/** Active, unexpired execution claims for a worker, optionally within one project. */
export async function getWorkerDispatchClaimState(
	workerId: string,
	projectId?: string,
): Promise<{ activeRuns: number; currentRunId: string | null }> {
	const predicates = [
		eq(dispatches.selectedWorkerId, workerId),
		inArray(dispatches.state, ['leased', 'running']),
		gt(dispatches.leaseExpiresAt, new Date()),
	];
	if (projectId) predicates.push(eq(dispatches.projectId, projectId));
	const [summary] = await getDb()
		.select({
			activeRuns: sql<number>`count(*)::int`,
			currentRunId: sql<string | null>`min(${dispatches.runId}::text)`,
		})
		.from(dispatches)
		.where(and(...predicates));
	return {
		activeRuns: summary?.activeRuns ?? 0,
		currentRunId: summary?.currentRunId ?? null,
	};
}

/**
 * Retrieve active, unexpired durable dispatch claims for a worker.
 */
export async function getActiveWorkerClaims(
	workerId: string,
): Promise<{ runId: string | null; projectId: string }[]> {
	return getDb()
		.select({
			runId: dispatches.runId,
			projectId: dispatches.projectId,
		})
		.from(dispatches)
		.where(
			and(
				eq(dispatches.selectedWorkerId, workerId),
				inArray(dispatches.state, ['leased', 'running']),
				gt(dispatches.leaseExpiresAt, new Date()),
			),
		)
		.orderBy(asc(dispatches.runId));
}

/** Settle a leased/running dispatch as `completed` with a terminal outcome. */
export async function completeDispatch(id: string, outcome: DispatchOutcome): Promise<boolean> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'completed',
			outcome,
			waitReason: null,
			leaseOwner: null,
			leaseExpiresAt: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning({ id: dispatches.id });
	return rows.length > 0;
}

/** Settle a leased/running dispatch as terminally `failed`. */
export async function failDispatch(id: string, error: string): Promise<boolean> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'failed',
			lastError: error,
			waitReason: null,
			leaseOwner: null,
			leaseExpiresAt: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning({ id: dispatches.id });
	return rows.length > 0;
}

/**
 * Cancel a waiting (`pending`/`retry-scheduled`) dispatch — the canonical
 * "never run this" operation behind terminate/put-back/queue-clear. Returns the
 * cancelled row (for best-effort wake-up removal), or `null` when the dispatch
 * was not in a cancellable state (already claimed, or already terminal).
 */
export async function cancelWaitingDispatch(
	id: string,
	reason: string,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'cancelled',
			lastError: reason,
			waitReason: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, [...WAITING_DISPATCH_STATES])))
		.returning();
	return rows[0] ?? null;
}

/**
 * Retire one **waiting dispatch together with its run row** — the settle behind
 * a newer event superseding work an earlier one left queued. Two callers apply it:
 * a board move retiring the phase an earlier move left queued (issue #909), to
 * each row {@link listRetirableBoardDispatchesForTask} returns, and a newer review
 * of a pull request retiring the Respond-to-review an earlier review left queued
 * (issue #1102), to each row {@link listEarlierWaitingRespondToReviewDispatches}
 * returns.
 *
 * Both writes happen in one transaction, and that pairing is the acceptance
 * criterion "a retired dispatch's run row is never left `deferred`": the
 * reconciler's startup backfill re-dispatches every deferred run with no active
 * dispatch (`listDeferredRunsWithoutActiveDispatch`), so a cancel that committed
 * without the run settle would be resurrected at the next router start. Modelled
 * on {@link cancelDeferredRunInDb}, which pairs the same two writes for
 * Terminate.
 *
 * The run settle spans every {@link UNSETTLED_RUN_STATUSES} — `running` as well
 * as the retry-pending pair — because a waiting dispatch and a `running` run is a
 * real, reachable pairing rather than an inconsistency: `deferBeforeRun`
 * (`src/worker/consumer.ts`) creates the run, hands its dispatch back to
 * `pending`, and only *then* writes `deferred` on the run, so a retirement
 * landing between those last two steps finds exactly that. Settling only the
 * retry-pending pair would leave that row `running`, the worker would finish
 * writing `deferred` over it, and the backfill would re-dispatch the phase the
 * card had just retired. The other half of closing that window is the settle's
 * own `fromStatus: 'running'` guard, which makes the worker's late write lose.
 * Nothing is written over a `completed`/`failed` run: a run that already settled
 * itself keeps its own outcome.
 *
 * The dispatch cancel is **conditional** on the row still waiting, which is what
 * makes "only waiting dispatches are retired" free of extra locking: a dispatch a
 * worker claimed in the meantime simply loses the update and survives, and the
 * caller is told by the `null` return.
 *
 * `cancellation` is the caller's to give (issue #1482). A board move is an
 * operator stopping that work on purpose — the queued twin of the running phase
 * a move to Backlog terminates with origin `board-backlog` — so the board
 * retirement passes `board-move` and the run reads **Canceled**, not **Failed**,
 * everywhere a recorded origin is honoured (the dashboard badge, `swarm run`,
 * the status counts, Resolve problem). Review-response supersession passes none:
 * a newer review superseding an older one is SWARM's own bookkeeping rather than
 * an operator's stop, so its run keeps the plain `failed` outcome it always had.
 *
 * Two things are deliberately *not* written on the run. `agentSessionId` and
 * `recovery` are left as they are — unlike {@link failRunFromStatus}, which nulls
 * the session — so a `retry-scheduled` board dispatch that held a preserved
 * session stays resumable. And no `failureDiagnosis` is recorded: no known
 * failure condition describes "the card asks for something else now" or "a newer
 * review is waiting", and the reason string already says it — the
 * automation-label gate settles without one for the same reason.
 */
export async function retireWaitingDispatch(
	id: string,
	reason: string,
	cancellation?: CancellationOrigin,
): Promise<{ dispatch: DispatchRow; runSettled: boolean } | null> {
	const db = getDb();
	return await db.transaction(async (tx) => {
		const now = new Date();
		const cancelled = await tx
			.update(dispatches)
			.set({
				state: 'cancelled',
				lastError: reason,
				waitReason: null,
				completedAt: now,
				updatedAt: now,
			})
			.where(and(eq(dispatches.id, id), inArray(dispatches.state, [...WAITING_DISPATCH_STATES])))
			.returning();
		const dispatch = cancelled[0];
		if (!dispatch) return null;

		if (!dispatch.runId) return { dispatch, runSettled: false };

		const settled = await tx
			.update(runs)
			.set({
				status: 'failed',
				error: reason,
				nextRetryAt: null,
				completedAt: now,
				...(cancellation ? { cancellation } : {}),
			})
			.where(and(eq(runs.id, dispatch.runId), inArray(runs.status, [...UNSETTLED_RUN_STATUSES])))
			.returning({ id: runs.id });
		await closeSettledRunAttempts(
			tx,
			settled.map((row) => row.id),
		);
		return { dispatch, runSettled: settled.length > 0 };
	});
}

/** Settle a leased/running dispatch as `cancelled` (user terminated the run). */
export async function cancelClaimedDispatch(id: string, reason: string): Promise<boolean> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'cancelled',
			lastError: reason,
			waitReason: null,
			leaseOwner: null,
			leaseExpiresAt: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning({ id: dispatches.id });
	return rows.length > 0;
}

export interface ScheduleDispatchRetryInput {
	jobPayload: SwarmJob;
	availableAt: Date;
	waitReason: DispatchWaitReason;
	attempt: number;
	runId?: string;
	/**
	 * The human-readable reason this attempt deferred (issue #567). `waitReason` is
	 * a category; this is the sentence an operator can act on — which for the
	 * unbounded `preserved-worker` wait is the only place outside the run-detail
	 * page that names the machine being waited for, since a gate refusal settles
	 * before any run row exists to write an `error` onto.
	 */
	lastError?: string;
}

/**
 * Defer a claimed dispatch to a scheduled retry: `leased`/`running` →
 * `retry-scheduled`, persisting the *derived* next-attempt payload (session
 * resume, PM dispatch intent, attempt counter) before any queue work happens.
 * Bumps `wakeSeq` so the retry's wake-up job id is fresh. Returns the updated
 * row (the publisher needs id + wakeSeq + availableAt), or `null` when the
 * dispatch was not claimed (e.g. a user cancellation settled it first).
 */
export async function scheduleDispatchRetry(
	id: string,
	input: ScheduleDispatchRetryInput,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'retry-scheduled',
			jobPayload: input.jobPayload,
			availableAt: input.availableAt,
			waitReason: input.waitReason,
			attempt: input.attempt,
			lastError: input.lastError,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			leaseOwner: null,
			leaseExpiresAt: null,
			selectedWorkerId: null,
			workerSessionId: null,
			workerFencingToken: null,
			...(input.runId !== undefined ? { runId: input.runId } : {}),
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning();
	return rows[0] ?? null;
}

export interface DeferDispatchToPendingInput {
	jobPayload: SwarmJob;
	waitReason: DispatchWaitReason;
	runId?: string;
	/**
	 * The repository the wait is keyed on, written when given — a `wip-limit` wait
	 * (issue #1185), whose board-driven dispatch would otherwise have none recorded.
	 */
	repository?: string;
}

/**
 * Return a claimed dispatch to `pending` — an event-woken pre-run wait such as
 * `wip-limit` or `task-in-flight`: eligible immediately, woken by whatever it
 * waits on freeing (or the reconciler), not by a timer.
 */
export async function deferDispatchToPending(
	id: string,
	input: DeferDispatchToPendingInput,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'pending',
			jobPayload: input.jobPayload,
			availableAt: now,
			waitReason: input.waitReason,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			leaseOwner: null,
			leaseExpiresAt: null,
			selectedWorkerId: null,
			workerSessionId: null,
			workerFencingToken: null,
			...(input.runId !== undefined ? { runId: input.runId } : {}),
			...(input.repository !== undefined ? { repository: input.repository } : {}),
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, ['leased', 'running'])))
		.returning();
	return rows[0] ?? null;
}

/**
 * Re-open a waiting dispatch for an immediate manual retry: reset the attempt
 * budget, apply the operator's overrides (already folded into `jobPayload`),
 * and make it eligible now. Conditional on the dispatch still waiting, so a
 * double-click or a race with the automatic pickup resolves to one retry.
 */
export async function reopenDispatchForManualRetry(
	id: string,
	jobPayload: SwarmJob,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'pending',
			jobPayload,
			availableAt: now,
			waitReason: 'manual-retry',
			attempt: 0,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			updatedAt: now,
		})
		.where(and(eq(dispatches.id, id), inArray(dispatches.state, [...WAITING_DISPATCH_STATES])))
		.returning();
	return rows[0] ?? null;
}

/**
 * Make a `transport-lost` automatic retry due **now**, carrying the late result its
 * orphaned attempt reported (issue #1076), so the wake-up settles the run with that
 * result instead of running the phase again.
 *
 * Modelled on {@link reopenDispatchForManualRetry}, with a narrower compare-and-set:
 * the row must still be the scheduled retry the reap left (`retry-scheduled` with
 * wait reason `transport-lost`) at the wake sequence the caller read its payload at.
 * Anything else has moved on — the retry was claimed, the operator pressed Retry now,
 * or the dispatch was cancelled — and the caller drops the result: whichever got
 * there first owns the dispatch. The attempt budget is left alone; this settles the
 * attempt that already ran rather than starting a new one.
 */
export async function adoptLateResultIntoScheduledRetry(
	id: string,
	expectedWakeSeq: number,
	jobPayload: SwarmJob,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'pending',
			jobPayload,
			availableAt: now,
			waitReason: 'late-result',
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.id, id),
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.waitReason, 'transport-lost'),
				eq(dispatches.wakeSeq, expectedWakeSeq),
			),
		)
		.returning();
	return rows[0] ?? null;
}

/**
 * Hand a waiting merge dispatch the result of the worker-side branch update it
 * asked for, and make it due **now** (issue #1117) — so the dispatch applies it
 * under its own claim on its next attempt rather than this write deciding the
 * merge's fate from outside.
 *
 * {@link adoptLateResultIntoScheduledRetry}'s compare-and-set, keyed the same way:
 * the row must still be waiting at the wake sequence the caller read its payload
 * at. A row that was claimed, cancelled or settled in the meantime is left alone
 * and the caller decides whether to read it again. The state, wait reason and
 * attempt budget are untouched — this only delivers an input to the wait the
 * dispatch is already in.
 */
export async function adoptWorkerBranchUpdateIntoWaitingMerge(
	id: string,
	expectedWakeSeq: number,
	jobPayload: SwarmJob,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			jobPayload,
			availableAt: now,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.id, id),
				inArray(dispatches.state, [...WAITING_DISPATCH_STATES]),
				eq(dispatches.wakeSeq, expectedWakeSeq),
			),
		)
		.returning();
	return rows[0] ?? null;
}

/**
 * The claim columns a stale-claim take-over was decided against, re-asserted in
 * its own UPDATE (issue #1017). Read off the same row the caller classified, so
 * "nothing has changed since I judged this claim dead" is a compare-and-set rather
 * than a second opinion taken a round trip later.
 */
export interface StaleDispatchClaim {
	leaseExpiresAt: Date | null;
	workerSessionId: string | null;
	workerFencingToken: number | null;
}

/**
 * `column` still holds exactly `value`, null included — every claim column is
 * nullable, and SQL equality against a null is unknown rather than true. Built as
 * one of two drizzle conditions rather than a raw `IS NOT DISTINCT FROM`
 * specifically so the column's own value mapper runs: a bare `Date` interpolated
 * into a `sql` template reaches a `timestamp` column as an offset-bearing string
 * Postgres then reads as local time, which silently never matches.
 */
function columnStillHolds<T>(column: AnyColumn, value: T | null): SQL | undefined {
	return value === null ? isNull(column) : eq(column, value);
}

/**
 * Take a `leased`/`running` dispatch back for an immediate manual retry, when its
 * lease has lapsed and nothing is therefore honouring its claim (issue #1017 —
 * `../../dispatch/claim-liveness.ts` is what decides that, and is the only caller's
 * gate).
 *
 * The transition itself is {@link deferDispatchToPending}'s, which has always
 * returned a claimed dispatch to `pending`: same states in, same claim columns
 * cleared, so the freed capacity, the abandoned worker binding, and the wake-up
 * sequence are all handled exactly as a capacity deferral handles them. What it
 * adds is {@link reopenDispatchForManualRetry}'s retry semantics — a fresh attempt
 * budget, the operator's overrides folded into `jobPayload`, eligible now — and the
 * compare-and-set below.
 *
 * **The CAS is the whole safety argument.** Liveness was judged off a row read a
 * moment earlier, and the two things that would invalidate it both write these
 * columns: a worker starting the phase renews `leaseExpiresAt`
 * ({@link markDispatchRunning}), and a different session claiming it rewrites
 * `workerSessionId`/`workerFencingToken` ({@link claimWorkerForDispatch}). Matching
 * all three as they were read means a claim that came alive in that window keeps
 * it, and the caller refuses instead of running the phase twice. Each is matched
 * through {@link columnStillHolds}, because every one of them is nullable.
 */
export async function takeOverStaleDispatchForManualRetry(
	id: string,
	jobPayload: SwarmJob,
	claim: StaleDispatchClaim,
): Promise<DispatchRow | null> {
	const now = new Date();
	const rows = await getDb()
		.update(dispatches)
		.set({
			state: 'pending',
			jobPayload,
			availableAt: now,
			waitReason: 'manual-retry',
			attempt: 0,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			leaseOwner: null,
			leaseExpiresAt: null,
			selectedWorkerId: null,
			workerSessionId: null,
			workerFencingToken: null,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.id, id),
				inArray(dispatches.state, [...EXECUTING_DISPATCH_STATES]),
				columnStillHolds(dispatches.leaseExpiresAt, claim.leaseExpiresAt),
				columnStillHolds(dispatches.workerSessionId, claim.workerSessionId),
				columnStillHolds(dispatches.workerFencingToken, claim.workerFencingToken),
			),
		)
		.returning();
	return rows[0] ?? null;
}

/** Resolve one dispatch by id. */
export async function getDispatchById(id: string): Promise<DispatchRow | undefined> {
	const rows = await getDb().select().from(dispatches).where(eq(dispatches.id, id)).limit(1);
	return rows[0];
}

/** The single active (non-terminal) dispatch for a run row, when one exists. */
export async function getActiveDispatchByRunId(runId: string): Promise<DispatchRow | undefined> {
	const rows = await getDb()
		.select()
		.from(dispatches)
		.where(and(eq(dispatches.runId, runId), inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES])))
		.limit(1);
	return rows[0];
}

/**
 * Whether any active dispatch carries one of these coalesce keys — the only link
 * between a run a retry left `deferred` and the recheck it waits on, which is
 * deliberately scheduled without a `runId` (issue #1049). Served by
 * `idx_dispatches_coalesce_key`; an empty key list is a free `false`.
 */
export async function hasActiveDispatchForCoalesceKeys(keys: readonly string[]): Promise<boolean> {
	if (keys.length === 0) return false;
	const rows = await getDb()
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(
			and(
				inArray(dispatches.coalesceKey, [...keys]),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Whether some *other* attempt is mid-execution against this task's checkout —
 * the dispatch-side worktree-lease liveness signal (issue #427). Counts only
 * {@link EXECUTING_DISPATCH_STATES}, and skips the asking attempt's own run
 * (which is already `running` by the time it provisions).
 *
 * A row whose `runId` is `null` always counts as live: a dispatch executing
 * without a run row is degraded, not idle, and still owns the checkout. That leg
 * is explicit because SQL `NULL <> 'x'` is unknown, not true, so `ne` alone would
 * silently drop it.
 *
 * One blind spot, by construction: `dispatches.taskId` is null until the trigger
 * registry resolves it (`src/db/schema/dispatches.ts`), so a just-claimed
 * `leased` dispatch is invisible here. It is harmless — such an attempt has not
 * provisioned yet and therefore holds no lease, so whichever of the two wins the
 * take-over blocks the other at its own gate — but do not read this leg as
 * "no executing attempt exists for this task".
 */
export async function hasExecutingDispatchForTask(
	projectId: string,
	taskId: string,
	excludeRunId?: string,
): Promise<boolean> {
	const conditions: (SQL | undefined)[] = [
		eq(dispatches.projectId, projectId),
		eq(dispatches.taskId, taskId),
		inArray(dispatches.state, [...EXECUTING_DISPATCH_STATES]),
	];
	if (excludeRunId) {
		conditions.push(or(isNull(dispatches.runId), ne(dispatches.runId, excludeRunId)));
	}
	const rows = await getDb()
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(and(...conditions))
		.limit(1);
	return rows.length > 0;
}

/**
 * The attempt currently executing against this task's checkout, and **which
 * phase** it is running — the worker-independent half of the in-flight collision
 * guard (issue #759). `inFlightPhaseByTask` (`src/worker/consumer.ts`) answers the
 * same question for one process only, which is why the guard's verdict used to
 * depend on which worker a dispatch happened to be routed to.
 *
 * Three legs carry the meaning:
 *
 * - Only {@link EXECUTING_DISPATCH_STATES}, for the same reason
 *   {@link hasExecutingDispatchForTask} counts only those: a `pending` or
 *   `retry-scheduled` attempt holds no checkout, and treating a queued one as an
 *   owner would make the wait it feeds unwakeable.
 * - `excludeDispatchId` skips **the asking dispatch**, which is already `leased`
 *   with its own `taskId`/`phase` recorded (`recordDispatchResolution`) by the time
 *   the guard runs and would otherwise find itself.
 * - `merge-automation` never counts: that dispatch kind carries a `taskId` but
 *   provisions no worktree and takes no slot (issue #292), so an approving Review's
 *   merge dispatch must not hold up the task's next phase. Written as `IS DISTINCT
 *   FROM` because SQL `NULL <> 'x'` is unknown, not true — `ne` alone would drop
 *   the null-`phase` rows this read exists to report.
 *
 * A row whose `phase` is null (the best-effort resolution write failed) is
 * returned with `phase: null`, which the caller must treat as *some other* phase:
 * only a known phase match may justify discarding work.
 *
 * One indexed row at most, on `(project_id, state)` — the same read cost the
 * lease-liveness gate above already pays on the dispatch path.
 */
export async function findExecutingDispatchForTask(
	projectId: string,
	taskId: string,
	excludeDispatchId?: string,
): Promise<{ id: string; phase: string | null } | undefined> {
	const rows = await getDb()
		.select({ id: dispatches.id, phase: dispatches.phase })
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.taskId, taskId),
				inArray(dispatches.state, [...EXECUTING_DISPATCH_STATES]),
				sql`${dispatches.phase} IS DISTINCT FROM 'merge-automation'`,
				...(excludeDispatchId ? [ne(dispatches.id, excludeDispatchId)] : []),
			),
		)
		.orderBy(asc(dispatches.createdAt))
		.limit(1);
	return rows[0];
}

/**
 * A **non-terminal Planning dispatch** for this task — the read that stops an
 * Implementation from overtaking the plan it was dispatched to consume (issue
 * #761). {@link findExecutingDispatchForTask} cannot answer this: a *queued*
 * Planning owns no checkout, which is exactly why that read excludes it, and yet
 * it is still the plan Implementation must wait for. Issue #754 measured the
 * window — 6.5 minutes between a Planning dispatch being created and starting,
 * during which an operator moving the card to ToDo produces a second delivery
 * that would claim first.
 *
 * Four things this read is, deliberately:
 *
 * - **All of {@link ACTIVE_DISPATCH_STATES}**, not just the executing pair. A
 *   Planning waiting for a worker, a WIP slot, a rate-limit reset, or its own
 *   `task-in-flight` turn has not settled, so its plan has not landed yet.
 * - **Keyed on `task_id`/`phase`**, columns the record already normalises when a
 *   claim resolves the trigger. Reaching into `jobPayload` for a board item id
 *   would put a provider-shaped path in shared code (ai/RULES.md §2).
 * - **One-directional.** Nothing asks the mirror question — no phase ever waits on
 *   a queued *Implementation* — so this read cannot participate in a cycle. It is
 *   an existence check, not a selector or a priority rule over the table.
 * - **Blind to a never-claimed dispatch**, whose `task_id`/`phase` are still null
 *   (`src/db/schema/dispatches.ts`). That is a queue hop rather than a wait, and
 *   matching on `phase IS NULL` instead would make two duplicate Implementation
 *   deliveries defer to each other.
 *
 * One indexed row at most, on `(project_id, state)` — the same read cost as the
 * executing lookup above, and paid only by an Implementation dispatch.
 */
export async function findActivePlanningDispatchForTask(
	projectId: string,
	taskId: string,
	excludeDispatchId?: string,
): Promise<{ id: string; state: string } | undefined> {
	const rows = await getDb()
		.select({ id: dispatches.id, state: dispatches.state })
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.taskId, taskId),
				eq(dispatches.phase, 'planning'),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
				...(excludeDispatchId ? [ne(dispatches.id, excludeDispatchId)] : []),
			),
		)
		.orderBy(asc(dispatches.createdAt))
		.limit(1);
	return rows[0];
}

/**
 * The **still-waiting board-driven dispatches this card's move supersedes**
 * (issue #909) — the read behind "a card's current column is the single source
 * of truth for which board-driven phase is queued for it". A board move creates
 * a dispatch and, until this, nothing ever retired one, so a card moved twice
 * accumulated one queued phase per move and issue #761 then made them queue
 * behind each other.
 *
 * Four things the predicate is, deliberately:
 *
 * - **Only {@link WAITING_DISPATCH_STATES}.** A `leased`/`running` dispatch is
 *   being executed against the task's checkout, and stopping one of those stays
 *   Terminate's job — a board move must never discard work already under way.
 * - **Only {@link BOARD_DRIVEN_PHASES}.** The load-bearing half of "SCM-driven
 *   phases are never retired by a board move": it is not enough that the
 *   PR-driven phases suffix their task ids, because a `review` uses the bare
 *   `task-<pr>` id and would otherwise collide with a card whose `taskRef` is the
 *   same number.
 * - **Blind to a null `phase`** — a dispatch whose trigger has not run yet
 *   (`src/db/schema/dispatches.ts`), exactly as
 *   {@link findActivePlanningDispatchForTask} is. That is a queue hop rather than
 *   a wait, it self-corrects at its own claim through the status-change gate, and
 *   matching `phase IS NULL` instead would make the two deliveries of one drag
 *   retire each other.
 * - **`phase <> keepPhase`** (when the card's new column calls for a phase at
 *   all). A *same-phase* waiting sibling is a duplicate delivery, which the
 *   existing dedup and `skipped-duplicate` machinery already owns.
 *
 * `repository` is deliberately absent from the key: `recordDispatchResolution`
 * writes that column only from a pull request, so it is null for a board-driven
 * dispatch — bar a `wip-limit` wait, the one that records it (issue #1185), which
 * a repository-free key matches all the same. The key is `(project_id, task_id,
 * phase, state)` — precisely the one the two task guards above already use.
 *
 * One indexed scan on `(project_id, state)`, the same read cost those guards
 * pay, and paid only by a board dispatch whose card's status genuinely changed.
 */
export async function listRetirableBoardDispatchesForTask(
	projectId: string,
	taskId: string,
	keepPhase: TriggerPhase | undefined,
	excludeDispatchId: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.taskId, taskId),
				inArray(dispatches.state, [...WAITING_DISPATCH_STATES]),
				inArray(dispatches.phase, [...BOARD_DRIVEN_PHASES]),
				ne(dispatches.id, excludeDispatchId),
				...(keepPhase ? [ne(dispatches.phase, keepPhase)] : []),
			),
		)
		.orderBy(asc(dispatches.createdAt));
}

/**
 * The **still-waiting Respond-to-review dispatches a newer review of the same pull
 * request supersedes** (issue #1102). Every Respond-to-review dispatch for a pull
 * request shares the `<pr>-respond` task id and therefore its run row, so an
 * earlier review's dispatch left waiting would otherwise both hold that row and,
 * once it ran, answer a review that is no longer the latest.
 *
 * Keyed on the normalized `(project_id, task_id, phase, state)` columns, never on
 * a payload path (ai/RULES.md §2), exactly as {@link listRetirableBoardDispatchesForTask}
 * is. Two further things the predicate is, deliberately:
 *
 * - **Only {@link WAITING_DISPATCH_STATES}.** A `leased`/`running` attempt is
 *   executing against the checkout, and stopping one stays Terminate's job.
 * - **Strictly `created_at < createdBefore`** — the asking dispatch's own creation
 *   time. A *re-evaluated* older dispatch (a retry of its own review) must never
 *   retire the newer review's dispatch, and the strict bound is what stops it.
 *
 * One indexed scan on `(project_id, state)`, the same read cost the task guards pay.
 */
export async function listEarlierWaitingRespondToReviewDispatches(
	projectId: string,
	taskId: string,
	excludeDispatchId: string,
	createdBefore: Date,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.taskId, taskId),
				eq(dispatches.phase, 'respond-to-review'),
				inArray(dispatches.state, [...WAITING_DISPATCH_STATES]),
				ne(dispatches.id, excludeDispatchId),
				lt(dispatches.createdAt, createdBefore),
			),
		)
		.orderBy(asc(dispatches.createdAt));
}

/**
 * The attempt currently executing a phase that **writes to this pull request's
 * head branch**, and which phase it is — the PR-scoped half of the in-flight
 * guard (issue #850). {@link findExecutingDispatchForTask} cannot answer this: it
 * keys on the worktree task id, and the four PR-driven phases carry deliberately
 * distinct suffixed ids, so no two phases of one pull request ever match there.
 *
 * Four legs carry the meaning:
 *
 * - Only {@link EXECUTING_DISPATCH_STATES}, for the same reason the task reads
 *   count only those: a queued attempt has pushed nothing, and treating one as a
 *   holder would make the wait it feeds unwakeable and admit a mutual defer.
 * - Only {@link BRANCH_WRITING_PHASES}. A `review` holds nothing (it checks the
 *   head out detached and read-only) and neither does `merge-automation`, so
 *   nothing ever waits behind either.
 * - **Keyed on the normalized `repository`/`pr_number` columns**, written when a
 *   claim resolves the trigger. Reaching into `jobPayload` for a PR number would
 *   put a provider-shaped path in shared code (ai/RULES.md §2). `repository` is in
 *   the key because a project spans several repositories (issue #684) and PR `42`
 *   in one is not PR `42` in another.
 * - `excludeDispatchId` skips **the asking dispatch**, which is already `leased`
 *   with its own coordinates recorded and would otherwise find itself.
 *
 * One deliberate difference from {@link findExecutingDispatchForTask}: a **null
 * `phase` does not match**. That read treats null as "some other phase" because
 * only a *known* match may justify discarding work; here the verdict turns on
 * *which* phase holds the pull request, so an unrecorded phase cannot be assumed
 * to be a writer — assuming it would defer a Review behind a Review.
 *
 * One indexed row at most, on `(project_id, state)` — the same read cost the task
 * guard beside it already pays on the dispatch path.
 */
export async function findExecutingWritingDispatchForPullRequest(
	projectId: string,
	repository: string,
	prNumber: string,
	excludeDispatchId?: string,
): Promise<{ id: string; phase: string | null } | undefined> {
	const rows = await getDb()
		.select({ id: dispatches.id, phase: dispatches.phase })
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.repository, repository),
				eq(dispatches.prNumber, prNumber),
				inArray(dispatches.state, [...EXECUTING_DISPATCH_STATES]),
				inArray(dispatches.phase, [...BRANCH_WRITING_PHASES]),
				...(excludeDispatchId ? [ne(dispatches.id, excludeDispatchId)] : []),
			),
		)
		.orderBy(asc(dispatches.createdAt))
		.limit(1);
	return rows[0];
}

/**
 * Whether **anything** is still due for this pull request — the cost gate the
 * unreviewed-pull-request recovery sweep applies before it spends a provider
 * read (`src/dispatch/unreviewed-pr-recovery.ts`, issue #862).
 *
 * Deliberately broader than {@link findExecutingWritingDispatchForPullRequest}
 * beside it, in both legs. All of {@link ACTIVE_DISPATCH_STATES}, not just the
 * executing pair: a slot-blocked attempt, a dependency-gated one and a
 * bounded retry inside its budget are all legitimate waiting, exactly as rule 1
 * of `classifyItemLiveness` (`src/dispatch/item-liveness.ts`) reads them. And
 * every phase, not just the branch-writing ones: a Review already in flight is
 * the single most important thing this must not disturb.
 *
 * **One blind spot, inherited and documented on {@link listActiveDispatchTaskRefs}:**
 * `repository`/`pr_number` are written only when a claim resolves the trigger
 * (`recordDispatchResolution`), so a dispatch seconds old is invisible here. That
 * window is covered by the PR+SHA Redis claim and the durable ledger reservation
 * the re-entered handler still takes — which is why this is a cost gate rather
 * than a correctness gate.
 *
 * **No index of its own, deliberately.** Migration `0057` added none for the PR
 * columns, and this read does not warrant one either: `(project_id, state)` —
 * covered by `idx_dispatches_project_state` — already narrows to a project's
 * *non-terminal* dispatches, a set bounded by concurrency plus queue backlog
 * rather than by table size, and the sweep issues at most one probe per candidate
 * pull request that already cleared its open/mergeable/SWARM-managed gates, once
 * per sweep interval. An index on `(project_id, repository, pr_number)` would tax
 * every insert and claim on the largest table in the schema to save a handful of
 * cheap probes per quarter hour.
 */
export async function hasActiveDispatchForPullRequest(
	projectId: string,
	repository: string,
	prNumber: string,
): Promise<boolean> {
	const rows = await getDb()
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.repository, repository),
				eq(dispatches.prNumber, prNumber),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * The dispatches waiting for this pull request's head branch to free (issue #850)
 * — what a settling writing phase wakes, the exact twin of
 * {@link listTaskInFlightWaits} over the PR key.
 */
export async function listPullRequestInFlightWaits(
	projectId: string,
	repository: string,
	prNumber: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.repository, repository),
				eq(dispatches.prNumber, prNumber),
				eq(dispatches.state, 'pending'),
				eq(dispatches.waitReason, 'pr-in-flight'),
			),
		)
		.orderBy(asc(dispatches.availableAt), asc(dispatches.createdAt));
}

/**
 * The merge-automation key both merge-queue reads share (issue #1114): one
 * project's merge dispatches for one repository. Keyed on the stored payload's
 * `repo` because a merge dispatch never writes the `repository` column — that is
 * written by `recordDispatchResolution`, which only trigger dispatches reach.
 */
function mergeQueueKey(projectId: string, repository: string) {
	return and(
		eq(dispatches.projectId, projectId),
		eq(dispatches.phase, 'merge-automation'),
		sql`${dispatches.jobPayload} ->> 'repo' = ${repository}`,
	);
}

/**
 * Every non-terminal merge-automation dispatch for one repository of one project,
 * in **arrival order** (`created_at`, then `id` so the order is total) — the merge
 * queue itself (issue #1114). Its head is the dispatch allowed to run the merge's
 * critical section; no lock is stored anywhere else.
 *
 * Lease liveness is deliberately *not* filtered here: the caller decides which
 * `leased`/`running` rows are dead (`classifyDispatchClaim`,
 * `../../dispatch/claim-liveness.ts`), which keeps that one judgement shared with
 * the manual-retry take-over rather than re-stated in SQL.
 *
 * No index of its own, for the reason {@link hasActiveDispatchForPullRequest}
 * states: `idx_dispatches_project_state` already narrows to a project's
 * non-terminal rows.
 */
export async function listActiveMergeDispatchesForRepository(
	projectId: string,
	repository: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				mergeQueueKey(projectId, repository),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
			),
		)
		.orderBy(asc(dispatches.createdAt), asc(dispatches.id));
}

/**
 * The merge dispatches waiting for their turn on this repository's merge queue
 * (issue #1114), in arrival order — what a settling holder wakes the first of.
 */
export async function listMergeQueueWaits(
	projectId: string,
	repository: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				mergeQueueKey(projectId, repository),
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.waitReason, 'merge-queue'),
			),
		)
		.orderBy(asc(dispatches.createdAt), asc(dispatches.id));
}

/**
 * The merge dispatches waiting on **this head's** checks (issue #1173): merge
 * automation's `recheck` retries whose `approvedHeadSha` is the head (the approved
 * one, or the one a base update advanced it onto), still holding a *delayed*
 * wake-up — what a green aggregate for the head wakes. Keyed on the head rather
 * than the pull request number because the checks are about the commit, and a
 * `checks` event's pull request number is only the provider's first guess for
 * that commit. No index of its own, for the reason {@link listMergeQueueWaits}
 * needs none.
 */
export async function listMergeChecksWaits(
	projectId: string,
	repository: string,
	headSha: string,
	asOf: Date = new Date(),
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				mergeQueueKey(projectId, repository),
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.waitReason, 'recheck'),
				sql`${dispatches.jobPayload} ->> 'approvedHeadSha' = ${headSha}`,
				gt(dispatches.availableAt, asOf),
			),
		)
		.orderBy(asc(dispatches.createdAt), asc(dispatches.id));
}

/**
 * The dispatches waiting for this task's checkout to free (issue #759) — what a
 * settling phase wakes.
 *
 * Returns every waiter rather than only the first: realistically a task has at
 * most one (the next phase in its sequence), and a second would otherwise sit
 * until the reconciler's next pass. Whichever loses the resulting race re-defers
 * under the same reason. Ordered on `availableAt` so the answer is deterministic.
 */
export async function listTaskInFlightWaits(
	projectId: string,
	taskId: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.taskId, taskId),
				eq(dispatches.state, 'pending'),
				eq(dispatches.waitReason, 'task-in-flight'),
			),
		)
		.orderBy(asc(dispatches.availableAt), asc(dispatches.createdAt));
}

/**
 * The project's dispatches waiting on the dependency gate (issue #1173) —
 * `dependency` retries still holding a *delayed* wake-up, which is what a blocker
 * in the project becoming done wakes. Project-wide on purpose: the gate is
 * token-free and re-reads the blockers itself, so matching the done item against
 * each payload's `dependencyBlockers` would buy nothing but provider-shaped
 * comparison in shared code.
 */
export async function listDependencyWaits(
	projectId: string,
	asOf: Date = new Date(),
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.waitReason, 'dependency'),
				gt(dispatches.availableAt, asOf),
			),
		)
		.orderBy(asc(dispatches.priority), asc(dispatches.availableAt), asc(dispatches.createdAt));
}

/**
 * The dispatches waiting on one repository's WIP limit (issue #1185), in the order a
 * freed slot admits them: queue priority, then **creation** order. Not
 * `availableAt`, which `deferDispatchToPending` re-dates on every re-defer — a
 * waiter that lost a race for a slot would otherwise fall behind newer tickets.
 */
export async function listWipLimitWaits(
	projectId: string,
	repository: string,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				eq(dispatches.repository, repository),
				eq(dispatches.state, 'pending'),
				eq(dispatches.waitReason, 'wip-limit'),
			),
		)
		.orderBy(asc(dispatches.priority), asc(dispatches.createdAt), asc(dispatches.id));
}

/**
 * How many dispatches wait on each repository's WIP limit (issue #1192) — the
 * dashboard's WIP panel's "n waiting". Scoped like `listActiveDispatchTaskRefs`: an
 * empty `projectIds` is answered without a query.
 */
export async function countWipLimitWaitsByRepository(
	projectIds?: readonly string[],
): Promise<{ projectId: string; repository: string; count: number }[]> {
	if (projectIds && projectIds.length === 0) return [];
	const conditions: SQL[] = [
		eq(dispatches.state, 'pending'),
		eq(dispatches.waitReason, 'wip-limit'),
		isNotNull(dispatches.repository),
	];
	if (projectIds) conditions.push(inArray(dispatches.projectId, [...projectIds]));
	const rows = await getDb()
		.select({
			projectId: dispatches.projectId,
			repository: dispatches.repository,
			count: sql<number>`count(*)::int`,
		})
		.from(dispatches)
		.where(and(...conditions))
		.groupBy(dispatches.projectId, dispatches.repository);
	return rows.flatMap((row) =>
		row.repository
			? [{ projectId: row.projectId, repository: row.repository, count: row.count }]
			: [],
	);
}

/** Every `(project, repository)` holding a `wip-limit` wait — the reconciler's sweep. */
export async function listRepositoriesWithWipWaits(): Promise<
	{ projectId: string; repository: string }[]
> {
	const rows = await getDb()
		.selectDistinct({ projectId: dispatches.projectId, repository: dispatches.repository })
		.from(dispatches)
		.where(and(eq(dispatches.state, 'pending'), eq(dispatches.waitReason, 'wip-limit')));
	return rows.flatMap((row) =>
		row.repository ? [{ projectId: row.projectId, repository: row.repository }] : [],
	);
}

/**
 * Every waiting dispatch (`pending`/`retry-scheduled`) — the canonical queue
 * read model (issue #284). Ordered to mirror dispatch intent: eligible-now
 * before scheduled-later, then priority (0 highest), then FIFO on availability.
 */
export async function listWaitingDispatches(projectId?: string): Promise<DispatchRow[]> {
	const where = projectId
		? and(
				eq(dispatches.projectId, projectId),
				inArray(dispatches.state, [...WAITING_DISPATCH_STATES]),
			)
		: inArray(dispatches.state, [...WAITING_DISPATCH_STATES]);
	return getDb()
		.select()
		.from(dispatches)
		.where(where)
		.orderBy(asc(dispatches.priority), asc(dispatches.availableAt), asc(dispatches.createdAt));
}

/**
 * Every open dispatch of one project — all of {@link ACTIVE_DISPATCH_STATES}, so
 * an executing attempt is listed beside the waiting ones — in
 * {@link listWaitingDispatches}' dispatch-intent order. The dispatch half of the
 * pipeline snapshot (issue #1340).
 *
 * Bounded by `limit` because the snapshot is meant as a cheap, periodic call; a
 * caller wanting to know whether the bound bit asks for one row more than it shows.
 */
export async function listOpenDispatchesForProject(
	projectId: string,
	limit: number,
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
			),
		)
		.orderBy(asc(dispatches.priority), asc(dispatches.availableAt), asc(dispatches.createdAt))
		.limit(limit);
}

/** Which task's or pull request's dispatches {@link listDispatchesForTask} reads. */
export interface DispatchHistoryFilter {
	/** Only dispatches resolved against this repository (`owner/repo`). */
	repository?: string;
	taskId?: string;
	prNumber?: string;
}

/**
 * Every dispatch — open and terminal — of one task or pull request in a project,
 * **oldest first** (issue #1340's dispatch history). With both `taskId` and
 * `prNumber` a row matching either is returned, since a task's board phases carry
 * no pull request and its pull request's phases carry the task id.
 *
 * Matched on the resolved `task_id`/`pr_number` columns only, so a dispatch never
 * claimed (the trigger never resolved it) is not found: reading its identity out of
 * `job_payload` would mean a provider-shaped id (ai/RULES.md §2).
 *
 * Bounded by `limit`, keeping the **newest** rows when the bound bites — a task that
 * has looped through hundreds of rechecks is diagnosed from its recent ones. A
 * filter naming neither a task nor a pull request is answered without a query, so it
 * can never widen into the whole project's history.
 */
export async function listDispatchesForTask(
	projectId: string,
	filter: DispatchHistoryFilter,
	limit: number,
): Promise<DispatchRow[]> {
	const identity: SQL[] = [];
	if (filter.taskId) identity.push(eq(dispatches.taskId, filter.taskId));
	if (filter.prNumber) identity.push(eq(dispatches.prNumber, filter.prNumber));
	if (identity.length === 0) return [];

	const conditions: SQL[] = [eq(dispatches.projectId, projectId), or(...identity) as SQL];
	if (filter.repository) conditions.push(eq(dispatches.repository, filter.repository));
	const newestFirst = await getDb()
		.select()
		.from(dispatches)
		.where(and(...conditions))
		.orderBy(desc(dispatches.createdAt), desc(dispatches.id))
		.limit(limit);
	return newestFirst.reverse();
}

/**
 * A non-terminal dispatch that has already resolved which task it is for — the
 * dispatch-side half of the item-liveness read model (issue #840,
 * `src/dispatch/item-liveness.ts`).
 */
export interface ActiveDispatchTaskRef {
	projectId: string;
	taskId: string;
	/** Null until a claim resolves the trigger (`src/db/schema/dispatches.ts`). */
	phase: string | null;
	/**
	 * Why the dispatch is waiting, when it is. Read by the dashboard's WIP read model
	 * (`src/queue/wip-usage.ts`, issue #1192), which must not count a ticket's own
	 * `wip-limit` wait as movement. Optional so a caller building refs by hand needs no edit.
	 */
	waitReason?: string | null;
}

/**
 * Every non-terminal dispatch that has resolved a task — the "something is still
 * due for this item" set, which is what steps an item back from `stalled`.
 *
 * All of {@link ACTIVE_DISPATCH_STATES} rather than only the waiting pair: a
 * slot-blocked dispatch, a dependency-gated one, and a bounded retry inside
 * its budget are all legitimate waiting, and so is one currently executing.
 *
 * Rows with a **null `task_id` are excluded**, deliberately: such a dispatch is
 * seconds old (ingress writes it, the claim resolves it), so it cannot be the
 * explanation for a multi-hour silence, and matching it to an item would mean
 * reaching into `jobPayload` for a provider-shaped id (ai/RULES.md §2). No
 * repository is returned because the row records none — the read model matches on
 * `(project, task)` and documents that as conservative in the safe direction.
 *
 * `projectIds` is the authorization scope; an empty array is short-circuited to an
 * empty result rather than widening the query back to every project.
 */
export async function listActiveDispatchTaskRefs(
	projectIds?: readonly string[],
): Promise<ActiveDispatchTaskRef[]> {
	// An empty scope means "no accessible project" — answered without a query, so
	// the filter can never be dropped and the read silently widened to every project.
	if (projectIds && projectIds.length === 0) return [];

	const conditions: SQL[] = [
		inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
		isNotNull(dispatches.taskId),
	];
	if (projectIds) {
		conditions.push(inArray(dispatches.projectId, [...projectIds]));
	}
	const rows = await getDb()
		.select({
			projectId: dispatches.projectId,
			taskId: dispatches.taskId,
			phase: dispatches.phase,
			waitReason: dispatches.waitReason,
		})
		.from(dispatches)
		.where(and(...conditions));
	// `task_id IS NOT NULL` above is the real filter; this narrows the nullable
	// column type without a non-null assertion.
	return rows.flatMap((row) =>
		row.taskId === null
			? []
			: [
					{
						projectId: row.projectId,
						taskId: row.taskId,
						phase: row.phase,
						waitReason: row.waitReason,
					},
				],
	);
}

/**
 * How many runnable dispatches the pool scheduler looks at (issue #533). The read
 * is ordered by the same dispatch intent as {@link listWaitingDispatches}, so a
 * backlog deeper than this drops only its lowest-ranked tail — work that would lose
 * every slot to the rows above it anyway. Bounded because this runs on the dispatch
 * path: a project sitting on hundreds of pending dispatches must not turn each
 * selection into a hundred-way match.
 */
export const POOL_DEMAND_LIMIT = 50;

/** Thrown by {@link lockActiveDispatchStatesForProject} when a claim holds the row. */
export class DispatchLockContendedError extends Error {
	constructor(projectId: string) {
		super(`A dispatch of project '${projectId}' is being claimed right now`);
		this.name = 'DispatchLockContendedError';
	}
}

/** True for a pg `55P03` lock-not-available, whether the code is on the error or its `cause`. */
function isLockUnavailable(err: unknown): boolean {
	if (typeof err !== 'object' || err === null) return false;
	if ((err as { code?: string }).code === '55P03') return true;
	const cause = (err as { cause?: unknown }).cause;
	return (
		typeof cause === 'object' && cause !== null && (cause as { code?: string }).code === '55P03'
	);
}

/**
 * Lock every non-terminal dispatch this project has and report the states found —
 * the dispatch half of the `projects.delete` guard (issue #854), and the reason that
 * guard is race-free rather than a read that a claim can slip past.
 *
 * `FOR UPDATE` over the `ACTIVE_DISPATCH_STATES` rows is what serializes deletion
 * against dispatching: every claim path takes a row lock on the dispatch it is
 * claiming (the conditional `UPDATE` in {@link claimDispatch}, the explicit
 * `SELECT … FOR UPDATE` in {@link claimWorkerForDispatch}), so a claim racing the
 * delete either commits first — and is then seen here as `leased`, refusing the
 * delete — or finds its row cascaded away once the delete's transaction commits,
 * updating zero rows and claiming nothing. A *new* dispatch cannot appear in the
 * window either: inserting one takes the FK's `FOR KEY SHARE` lock on the `projects`
 * row the same transaction holds `FOR UPDATE`.
 *
 * `NOWAIT`, not a wait, and that is deliberate: {@link claimWorkerForDispatch} locks
 * the dispatch row *before* the project row, the opposite order to the delete's, so a
 * delete that waited here could sit in a lock cycle with a claim waiting on the
 * project row — an ABBA deadlock Postgres would break by aborting one of them at
 * random. Failing fast instead turns that into a plain, explainable refusal: a claim
 * is in progress, so there *is* work in flight, and the operator retries.
 *
 * Must be called inside a transaction that already locked the project row, or the
 * locks it takes are released immediately and prove nothing.
 *
 * @throws DispatchLockContendedError when a concurrent claim holds one of the rows.
 */
export async function lockActiveDispatchStatesForProject(
	projectId: string,
	tx: Pick<ReturnType<typeof getDb>, 'select'>,
): Promise<DispatchState[]> {
	try {
		const rows = await tx
			.select({ state: dispatches.state })
			.from(dispatches)
			.where(
				and(
					eq(dispatches.projectId, projectId),
					inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
				),
			)
			.for('update', { noWait: true });
		return rows.map((row) => row.state as DispatchState);
	} catch (err) {
		if (isLockUnavailable(err)) throw new DispatchLockContendedError(projectId);
		throw err;
	}
}

/**
 * The project's runnable dispatches that still need a worker — the demand side of
 * pool-aware scheduling (issue #533). A dispatch qualifies when it is non-terminal,
 * has not already claimed a worker (`selectedWorkerId` — one that has consumed that
 * worker's capacity, which the availability snapshot already reflects), and is due
 * now rather than scheduled into the future.
 *
 * `leased` rows are deliberately included: with the consumer processing several
 * dispatches at once, the contender that most needs a scarce worker is often one
 * being gated at this very moment, and both sides matching over the same snapshot is
 * what lets them agree without a shared lock.
 */
export async function listRunnableDispatchesForPool(
	projectId: string,
	asOf: Date = new Date(),
): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, projectId),
				inArray(dispatches.state, ['pending', 'retry-scheduled', 'leased']),
				isNull(dispatches.selectedWorkerId),
				lte(dispatches.availableAt, asOf),
			),
		)
		.orderBy(asc(dispatches.priority), asc(dispatches.availableAt), asc(dispatches.createdAt))
		.limit(POOL_DEMAND_LIMIT);
}

/**
 * The wait reasons an *availability* wake-up may promote (issue #610) — the ones
 * the dispatch gate records when nothing structural is wrong and a machine
 * merely has to become available (issue #607 is what made them distinguishable
 * on the row).
 *
 * `worker-authorization` is deliberately absent: a worker connecting or freeing
 * capacity cannot grant sharing consent, approve an enrollment, permit a phase,
 * or teach a machine a CLI, so promoting such a row would only spend its budget
 * faster while changing nothing. It keeps the timed cadence.
 *
 * `worker-rate-limited` is deliberately **present** (issue #988), and the
 * distinction is worth stating because the reason reads like the absent one: an
 * individual machine's cool-down really is cleared by time alone, but the row
 * records an *aggregate* refusal over every candidate, and a machine that enrolls,
 * connects, or frees capacity is exactly the event that can make one of them
 * routable while the cooling ones sit out. A wake that finds every candidate still
 * cooling simply re-refuses, token-free — the same cost every other availability
 * promotion already accepts.
 *
 * `admin-worker` (issue #1419) is present on the same reasoning: it too is an
 * aggregate over the project's workers, and a qualifying machine enrolling,
 * connecting or freeing a slot is what clears it. So is `worker-cli-logged-out`
 * (issue #1500): a machine whose CLI is logged in connecting is what clears it.
 *
 * **Both readers must derive from this one const.** The candidate listing
 * ({@link listAvailabilityWaitsForWorker}) and the conditional re-date
 * ({@link promoteDispatchToImmediateWake}) gate independently, and the promotion
 * removes the live wake-up between them: a reason listed but not promotable is
 * stripped of its wake-up, refused by the re-date, and left to the reconciler's
 * republish — silently.
 *
 * `merge-queue` (issue #1114) is here for the re-date, not the worker listing:
 * it is the same "a `retry-scheduled` row holding a delayed wake-up is woken
 * early" move, made by a merge-queue holder settling
 * (`promoteMergeQueueWaits`) rather than by a worker becoming available, with
 * its own candidate read ({@link listMergeQueueWaits}).
 *
 * `recheck` (issue #1173) is here for the re-date too, and likewise never listed
 * by the worker listing: a merge-automation retry pinned to a head is woken when
 * that head's checks complete green (`promoteMergeChecksWaits`), with its own
 * candidate read ({@link listMergeChecksWaits}) that lists merge-automation rows
 * only — so the review gate's own `recheck` waits are never promoted.
 *
 * `dependency` (issue #1173) is here for the re-date as well, and never listed by
 * the worker listing: a blocker in the project becoming done wakes the project's
 * dependency waits (`promoteDependencyWaits`), with its own candidate read
 * ({@link listDependencyWaits}). The dependency gate still re-reads the blockers,
 * so a dependent that is still blocked simply re-defers.
 */
export const PROMOTABLE_AVAILABILITY_WAIT_REASONS = [
	'worker-eligibility',
	'worker-rate-limited',
	'worker-cli-logged-out',
	'admin-worker',
	'preserved-worker',
	'merge-queue',
	'recheck',
	'dependency',
] as const satisfies readonly DispatchWaitReason[];

/**
 * The subset of {@link PROMOTABLE_AVAILABILITY_WAIT_REASONS} offered by **project
 * enrollment** rather than by a recorded machine — the aggregate refusals the
 * dispatch gate records when no candidate could take the work right now.
 * `preserved-worker` is excluded because it is keyed on the pinned machine
 * instead (see {@link listAvailabilityWaitsForWorker}).
 */
const ROUTABLE_ENROLLMENT_WAIT_REASONS = [
	'worker-eligibility',
	'worker-rate-limited',
	'worker-cli-logged-out',
	'admin-worker',
] as const satisfies readonly DispatchWaitReason[];

/**
 * Availability-blocked dispatches that this worker becoming available could
 * start (issue #610) — the candidate set for an early wake-up, keyed on the two
 * different things the waits are actually waiting for:
 *
 * - `worker-eligibility`, `worker-rate-limited`, `worker-cli-logged-out` (issue
 *   #1500) and `admin-worker` (issue #1419) —
 *   any dispatch in a project
 *   this worker is **routable** enrolled in (`isRoutable`: an active enrollment
 *   with its owner's sharing consent). Deliberately no narrower: the row records a
 *   category, not the roster walk behind it, and re-deriving affinity or target
 *   capability here would mean a board read per waiting dispatch. A wake-up it did
 *   not need costs one token-free re-evaluation, which is what the gate does
 *   anyway — which is also why the cooling refusal joins this leg (issue #988)
 *   rather than getting a wake-up rule of its own: it is an aggregate over every
 *   candidate, and *this* machine may be the one that is not cooling.
 * - `preserved-worker` — keyed on the **recorded machine**
 *   (`runs.recovery.preservedWorkerId`), never on project enrollment: the gate
 *   honours a pin to a machine that is no longer an enrolled candidate at all
 *   (issue #567), so enrollment is the wrong question for this wait.
 *
 * Only rows whose wake-up is still *delayed* (`availableAt` in the future) are
 * candidates — a dispatch already due needs no promotion, and its wake-up may
 * be mid-flight, which is what makes {@link promoteDispatchToImmediateWake}'s
 * remove-then-re-date sequence safe for the caller.
 */
export async function listAvailabilityWaitsForWorker(
	workerId: string,
	asOf: Date = new Date(),
): Promise<DispatchRow[]> {
	const db = getDb();
	const routableProjects = db
		.select({ projectId: workerProjectEnrollments.projectId })
		.from(workerProjectEnrollments)
		.where(
			and(
				eq(workerProjectEnrollments.workerId, workerId),
				eq(workerProjectEnrollments.status, 'active'),
				eq(workerProjectEnrollments.sharingConsent, true),
			),
		);
	const pinnedRuns = db
		.select({ id: runs.id })
		.from(runs)
		.where(sql`${runs.recovery} ->> 'preservedWorkerId' = ${workerId}`);
	return db
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.state, 'retry-scheduled'),
				gt(dispatches.availableAt, asOf),
				or(
					and(
						inArray(dispatches.waitReason, [...ROUTABLE_ENROLLMENT_WAIT_REASONS]),
						inArray(dispatches.projectId, routableProjects),
					),
					and(eq(dispatches.waitReason, 'preserved-worker'), inArray(dispatches.runId, pinnedRuns)),
				),
			),
		)
		.orderBy(asc(dispatches.priority), asc(dispatches.availableAt), asc(dispatches.createdAt));
}

/**
 * Re-date one availability-blocked dispatch to be eligible **now** and bump its
 * wake sequence, so the caller can publish a fresh wake-up in place of the
 * delayed one it just removed (issue #610).
 *
 * Conditional on the row still sitting on `wakeSeq` — which is what makes
 * concurrent wake-ups from two workers resolve to at most one promotion per
 * dispatch, and what stops a row that was claimed, cancelled, or re-deferred in
 * the meantime from being dragged back. The `availableAt > asOf` leg makes a
 * repeat call a no-op rather than a second promotion. Returns the updated row,
 * or `null` when the dispatch moved on.
 *
 * It does **not** touch the attempt counter or the stored payload: the woken job
 * re-enters `processJob` exactly as the timer would have, spending the budget the
 * previous settle persisted rather than a fresh one, and may defer again.
 */
export async function promoteDispatchToImmediateWake(
	id: string,
	wakeSeq: number,
	asOf: Date = new Date(),
): Promise<DispatchRow | null> {
	const rows = await getDb()
		.update(dispatches)
		.set({
			availableAt: asOf,
			wakeSeq: sql`${dispatches.wakeSeq} + 1`,
			updatedAt: asOf,
		})
		.where(
			and(
				eq(dispatches.id, id),
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.wakeSeq, wakeSeq),
				gt(dispatches.availableAt, asOf),
				inArray(dispatches.waitReason, [...PROMOTABLE_AVAILABILITY_WAIT_REASONS]),
			),
		)
		.returning();
	return rows[0] ?? null;
}

/**
 * Cancel every non-terminal `worker-update` dispatch for this machine — the
 * dispatch twin of `supersedeWorkerUpdateRun` (`./runsRepository.ts`), called
 * from inside `requestWorkerUpdate`'s own transaction (issue #972).
 *
 * Re-targeting is the only "cancel" an update request has: the `workers` row
 * keeps one request, so the previous request's dispatch must not linger
 * non-terminal, both because it would push a build the row has moved off and
 * because it would sit in the queue as a unit nothing can ever settle.
 *
 * Keyed on the payload's own `workerId` rather than on a column: the machine is
 * this variant's subject and no dispatch column names one (`selected_worker_id`
 * is the *executing* worker, which for this kind is always null — the control
 * plane pushes the frame itself).
 */
export async function supersedeWorkerUpdateDispatches(
	workerId: string,
	reason: string,
	db: DispatchWriteExecutor = getDb(),
): Promise<void> {
	const now = new Date();
	await db
		.update(dispatches)
		.set({
			state: 'cancelled',
			lastError: reason,
			waitReason: null,
			leaseOwner: null,
			leaseExpiresAt: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
				eq(dispatches.phase, 'worker-update'),
				sql`${dispatches.jobPayload} ->> 'workerId' = ${workerId}`,
			),
		);
}

/**
 * The update dispatch this machine's reconnection unblocks (issue #972): its
 * `worker-update` row waiting out a `not-connected` push on the timed backstop,
 * with a wake-up still in the future.
 *
 * Mirrors {@link listAvailabilityWaitsForWorker}'s predicate shape
 * (`retry-scheduled` plus a still-future `available_at`), which is what makes
 * {@link promoteDispatchToImmediateWake}'s remove-then-re-date sequence safe for
 * it. A dedicated query rather than a third leg on that one, because its
 * `worker-eligibility` leg is keyed on *routable project enrollment* while a
 * worker-update dispatch deliberately hangs off the machine's oldest enrollment
 * whatever its status (issue #971) — the generic query would miss exactly the
 * machines this has to reach.
 *
 * At most one: a fresh request supersedes the previous machine's dispatch in the
 * same transaction that records it ({@link supersedeWorkerUpdateDispatches}).
 */
export async function findWakeableWorkerUpdateDispatch(
	workerId: string,
	asOf: Date = new Date(),
): Promise<DispatchRow | undefined> {
	const rows = await getDb()
		.select()
		.from(dispatches)
		.where(
			and(
				eq(dispatches.state, 'retry-scheduled'),
				eq(dispatches.phase, 'worker-update'),
				gt(dispatches.availableAt, asOf),
				sql`${dispatches.jobPayload} ->> 'workerId' = ${workerId}`,
			),
		)
		.orderBy(asc(dispatches.createdAt))
		.limit(1);
	return rows[0];
}

/**
 * Supersede prior waiting dispatches carrying this coalesce key — the
 * cancel-and-replace half of a bounded recheck. Returns the superseded rows so
 * the caller can best-effort remove their wake-up jobs.
 */
export async function supersedeDispatchesByCoalesceKey(
	coalesceKey: string,
	excludeId?: string,
): Promise<DispatchRow[]> {
	const now = new Date();
	return getDb()
		.update(dispatches)
		.set({
			state: 'completed',
			outcome: 'superseded',
			waitReason: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.coalesceKey, coalesceKey),
				inArray(dispatches.state, [...WAITING_DISPATCH_STATES]),
				...(excludeId ? [ne(dispatches.id, excludeId)] : []),
			),
		)
		.returning();
}

/**
 * Fail every leased/running dispatch whose lease expired before `asOf` — the
 * reconciler's dead-worker reclaim. The cutoff is required so no caller can
 * accidentally reap another worker host's still-live lease.
 */
export async function failExpiredDispatchLeases(
	reason: string,
	asOf: Date,
): Promise<DispatchRow[]> {
	const now = new Date();
	return getDb()
		.update(dispatches)
		.set({
			state: 'failed',
			lastError: reason,
			leaseOwner: null,
			leaseExpiresAt: null,
			waitReason: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(
			and(inArray(dispatches.state, ['leased', 'running']), lte(dispatches.leaseExpiresAt, asOf)),
		)
		.returning();
}

/**
 * Fail this worker's claims from an older fenced session. A newly acquired
 * session proves every different token for the same worker is stale even when
 * its dispatch lease has not reached its longer agent-timeout expiry yet.
 */
export async function failSupersededWorkerDispatchClaims(
	workerId: string,
	activeFencingToken: number,
	reason: string,
): Promise<DispatchRow[]> {
	const now = new Date();
	return getDb()
		.update(dispatches)
		.set({
			state: 'failed',
			lastError: reason,
			leaseOwner: null,
			leaseExpiresAt: null,
			waitReason: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				eq(dispatches.selectedWorkerId, workerId),
				inArray(dispatches.state, ['leased', 'running']),
				sql`${dispatches.workerFencingToken} IS DISTINCT FROM ${activeFencingToken}`,
			),
		)
		.returning();
}

/**
 * Cancel every waiting dispatch (optionally project-scoped) — the canonical
 * "clear the queue" operation. Returns the cancelled rows for wake-up cleanup.
 */
export async function cancelAllWaitingDispatches(
	reason: string,
	projectId?: string,
): Promise<DispatchRow[]> {
	const now = new Date();
	const stateCond = inArray(dispatches.state, [...WAITING_DISPATCH_STATES]);
	return getDb()
		.update(dispatches)
		.set({
			state: 'cancelled',
			lastError: reason,
			waitReason: null,
			completedAt: now,
			updatedAt: now,
		})
		.where(projectId ? and(eq(dispatches.projectId, projectId), stateCond) : stateCond)
		.returning();
}

/**
 * Waiting dispatches that need a wake-up (re-)published: every
 * `retry-scheduled` row plus `pending` rows not waiting on a repository's WIP
 * limit (issue #1185) — those are woken by slot releases, not timers, and re-evaluating every WIP waiter each pass would cost a board re-read
 * apiece. Publishing is idempotent
 * (deterministic wake ids), so returning rows whose wake-up still exists is
 * fine — the re-add is a queue no-op.
 */
export async function listWakeablePendingDispatches(): Promise<DispatchRow[]> {
	return getDb()
		.select()
		.from(dispatches)
		.where(
			sql`(${dispatches.state} = 'retry-scheduled') OR (${dispatches.state} = 'pending' AND (${dispatches.waitReason} IS NULL OR ${dispatches.waitReason} <> 'wip-limit'))`,
		);
}

/**
 * Retry-pending runs (`deferred`, or `checkpointed` — issue #503) with no active
 * dispatch — legacy orphans whose retry intent survives only on the run row
 * (`job_payload`, `next_retry_at`). The startup backfill turns each into a
 * `retry-scheduled` dispatch (issue #284's #269/#279 repair).
 *
 * Pipeline work only, and returned already narrowed to {@link PipelineRunRow}
 * (issue #971): a maintenance run is not a phase the reconciler could re-dispatch,
 * and narrowing here is what keeps one out of `backfillOrphanedDeferredRuns`
 * (`../../dispatch/reconciler.ts`) rather than each of its reads having to notice.
 *
 * `settledBefore` is the periodic pass's settle grace (issue #1210): a run any of
 * whose dispatches — active or settled — was updated after it, or whose Reset
 * began after it (`runs.reset_started_at`), is left out, so a Reset's
 * cancel-then-recreate window — including a Reset of a run with no active
 * dispatch, which touches no dispatch row — and any other just-settled hand-off
 * is never read as an orphan. Without it the read is the startup pass's, which
 * runs before anything else can be mid-hand-off.
 */
export async function listDeferredRunsWithoutActiveDispatch(
	options: { settledBefore?: Date } = {},
): Promise<PipelineRunRow[]> {
	const active = getDb()
		.select({ runId: dispatches.runId })
		.from(dispatches)
		.where(
			and(
				inArray(dispatches.state, [...ACTIVE_DISPATCH_STATES]),
				sql`${dispatches.runId} IS NOT NULL`,
			),
		);
	const { settledBefore } = options;
	const recentlyTouched = settledBefore
		? getDb()
				.select({ runId: dispatches.runId })
				.from(dispatches)
				.where(and(sql`${dispatches.runId} IS NOT NULL`, gt(dispatches.updatedAt, settledBefore)))
		: undefined;
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				inArray(runs.status, [...RETRY_PENDING_RUN_STATUSES]),
				notInArray(runs.id, active),
				recentlyTouched ? notInArray(runs.id, recentlyTouched) : undefined,
				settledBefore ? notResetSince(settledBefore) : undefined,
			),
		);
	return rows.filter(isPipelineRun);
}

/** A run whose Reset has not begun since `since` (issue #1210). */
function notResetSince(since: Date): SQL | undefined {
	return or(isNull(runs.resetStartedAt), lte(runs.resetStartedAt, since));
}

/**
 * Import one orphan {@link listDeferredRunsWithoutActiveDispatch} returned, under a
 * lock on its run row (issue #1210). The row is re-read `FOR UPDATE` and must still
 * be retry-pending — and, with `settledBefore`, still not reset since then — and
 * `build` derives the dispatch from *that* read, so the import never runs on a
 * payload read before a concurrent Reset sanitised it. The lock is what makes the
 * check hold: a Reset stamps `reset_started_at` before it cancels anything, so its
 * stamp either commits first and this skips, or waits behind this transaction and
 * then finds — and cancels — the dispatch it created. `null` when the run changed
 * under the pass or `build` declined it.
 */
export async function createDispatchForOrphanedRun(
	runId: string,
	options: { settledBefore?: Date },
	build: (run: PipelineRunRow) => CreateDispatchInput | null,
): Promise<DispatchRow | null> {
	const { settledBefore } = options;
	return getDb().transaction(async (tx) => {
		const [run] = await tx
			.select()
			.from(runs)
			.where(
				and(
					eq(runs.id, runId),
					inArray(runs.status, [...RETRY_PENDING_RUN_STATUSES]),
					settledBefore ? notResetSince(settledBefore) : undefined,
				),
			)
			.for('update')
			.limit(1);
		if (!run || !isPipelineRun(run)) return null;
		const input = build(run);
		if (!input) return null;
		const { dispatch } = await createDispatch(input, tx);
		return dispatch;
	});
}

/** Whether any dispatch rows exist at all — used to gate one-time backfills. */
export async function countDispatches(): Promise<number> {
	const rows = await getDb().select({ n: sql<number>`count(*)::int` }).from(dispatches);
	return rows[0]?.n ?? 0;
}
