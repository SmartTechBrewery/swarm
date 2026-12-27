import { sql } from 'drizzle-orm';
import {
	type AnyPgColumn,
	bigint,
	bigserial,
	boolean,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from 'drizzle-orm/pg-core';
import type { AgentUsage } from '../../harness/usage.js';
import type { WorkerUpdateRunOutcome } from '../../identity/worker-update-run.js';
import type { Checkpoint } from '../../pipeline/checkpoint.js';
import type { ProposedScope } from '../../pipeline/planning.js';
import type { ResolveProblemOutcome } from '../../pipeline/resolve-problem.js';
import type { CancellationOrigin } from '../../queue/cancellation.js';
import type { SwarmJob } from '../../queue/jobs.js';
import type { CiDiagnosis } from '../../scm/ci-diagnosis.js';
import type { ReviewAbsorbed } from '../../scm/delivery.js';
import type { FailureDiagnosis } from '../../worker/failure-diagnosis.js';
import { projects } from './projects.js';
import { users } from './users.js';
import { workers } from './workers.js';

export const runs = pgTable(
	'runs',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		/**
		 * What kind of work this run records (issue #971) — `'pipeline'` for a phase
		 * run against a repository, and one value per kind of **machine maintenance**
		 * SWARM executes on a worker, of which `'worker-update'` is the first.
		 *
		 * NOT NULL with a `'pipeline'` default, and the default is load-bearing: every
		 * row written before this column existed is pipeline work, so nothing is
		 * backfilled and the pre-existing behaviour is verbatim what an unstated kind
		 * means.
		 *
		 * It is a discriminator, never an inference: a reader that wants pipeline work
		 * asks for `kind = 'pipeline'` positively rather than testing a null
		 * coordinate, so a second maintenance kind is excluded from every one of those
		 * readers by construction rather than by each of them being edited again. The
		 * vocabulary lives beside the writers, in `RunKind`
		 * (`../repositories/runsRepository.ts`).
		 */
		kind: text('kind').notNull().default('pipeline'),
		/**
		 * The repository this run acted on, in `ProjectConfig.repo`'s `owner/repo`
		 * form (issue #683) — denormalized alongside `project_id` rather than joined
		 * through it, exactly as `review_verdicts.repository` is
		 * (`src/db/schema/reviewVerdicts.ts`).
		 *
		 * **Null for a maintenance run** (`kind <> 'pipeline'`, issue #971): moving a
		 * machine to a new build acts on no repository and provisions no worktree, so
		 * naming the project's repo here would be a lie — and the nullability is what
		 * makes the type-checker, rather than each reader's memory, keep a maintenance
		 * run out of every path that assumes a phase-against-a-worktree.
		 *
		 * A project id alone does not identify a repository: it does so only while a
		 * project owns exactly one repo, which is what makes every value derived from
		 * `project.repo` (PR links, prior-review lookups) ambiguous the moment a
		 * project spans several. Recording it here makes the run itself the answer to
		 * "which repo was this for?".
		 *
		 * Written once, at creation (`createRun`), from the repository the dispatch
		 * resolved; deliberately *not* rewritten by a retry
		 * ({@link resetRunToRunning}) — a retry re-runs the same work against the
		 * same repository.
		 */
		repository: text('repository'),
		/**
		 * The worktree/branch/PR identity this run's work is keyed on. **Null for a
		 * maintenance run** (issue #971) — see {@link runs.repository} for why the two
		 * coordinates drop `NOT NULL` together.
		 */
		taskId: text('task_id'),
		workItemId: text('work_item_id'),
		workItemTitle: text('work_item_title'),
		workItemUrl: text('work_item_url'),
		prNumber: text('pr_number'),
		/**
		 * PR title for PR-driven phases (review / respond-to-*), fetched
		 * best-effort at run creation (`tryCreateRun`). Nullable: board-driven
		 * phases (planning/implementation) carry a `workItemTitle` instead, and
		 * pre-existing rows have none.
		 */
		prTitle: text('pr_title'),
		/**
		 * The pull request this run *produced*, as its provider-neutral URL — the PR
		 * end of the worker→PR attribution record (ADR-004 §4, issue #398). Distinct
		 * from `prNumber`, which is the PR a PR-*driven* run acted on: only a phase
		 * that creates a PR (Implementation) sets this, reported in its phase result
		 * and persisted at settle. Nullable for every other phase and every
		 * pre-existing row. Deliberately *not* cleared on a retry
		 * ({@link resetRunToRunning}): the PR is a real external artifact that
		 * outlives the attempt.
		 */
		producedPrUrl: text('produced_pr_url'),
		/**
		 * What this run is doing, as free `text` it has always been. The vocabulary is
		 * `TriggerPhase` for a pipeline run and the maintenance kind's own name
		 * otherwise (`'worker-update'`, issue #971) — but **`kind` is the
		 * discriminator, never `phase`**: a reader telling maintenance from pipeline
		 * work asks the column that exists to answer it.
		 */
		phase: text('phase').notNull(),
		/**
		 * The per-machine request id this maintenance run was created for (issue #971)
		 * — `workers.update_request_id` for a `'worker-update'` run, which is the key
		 * the machine's own report settles this row by
		 * ({@link settleWorkerUpdateRun}). Null for a pipeline run.
		 *
		 * A **partial** unique index where `kind <> 'pipeline'` keeps a request id
		 * naming at most one run, so the settle can key on it alone.
		 */
		maintenanceRequestId: uuid('maintenance_request_id'),
		/**
		 * What this maintenance run is moving its machine to (issue #971) — the build
		 * ref for a `'worker-update'` run. Null for a pipeline run.
		 *
		 * Denormalized rather than read back off `workers.update_target`, which the
		 * next request overwrites: the run would otherwise stop naming the build it
		 * was actually for.
		 */
		maintenanceTarget: text('maintenance_target'),
		/**
		 * The display name the machine carried when this maintenance run was created
		 * (issue #971) — the run's own record of *which machine* it is about, and the
		 * only one that outlives the machine.
		 *
		 * Denormalized for exactly the reason {@link runs.workerUserId} is, and the
		 * case is sharper here: `worker_id` is `ON DELETE SET NULL`, so retiring a
		 * machine would otherwise erase the single coordinate a maintenance run exists
		 * to state — and retirement is precisely when "what did this machine last do?"
		 * gets asked. A later rename is not backfilled either: the row names the
		 * machine as it was when it was asked.
		 *
		 * Null for a pipeline run, which states its repository and task instead and
		 * reads perfectly well with no machine named at all.
		 */
		maintenanceMachine: text('maintenance_machine'),
		/**
		 * What became of a `'worker-update'` run's request (issue #1510) — the
		 * `WorkerUpdateRunOutcome` vocabulary (`../../identity/worker-update-run.ts`).
		 * It is what tells "applied, restarting" from "came back on the new build" from
		 * "applied and never came back", which `status` alone cannot: the first is still
		 * `running`, the last `failed` like a refusal. Null until the machine answers,
		 * and for every pipeline run.
		 */
		maintenanceOutcome: text('maintenance_outcome').$type<WorkerUpdateRunOutcome>(),
		/**
		 * When the machine reported `applied`/`adopted` (issue #1510) — the instant the
		 * come-back window is measured from, and the one a lease must postdate to count
		 * as a new daemon coming back. Null otherwise.
		 */
		maintenanceReportedAt: timestamp('maintenance_reported_at'),
		/**
		 * The commit the machine declared when it reported a restart (issue #1510) — the
		 * build it was moving *off*. Only consulted when the target is a branch or tag,
		 * which a declared commit cannot be compared against: a come-back whose commit
		 * has not moved returned to the old build. Null when none was declared.
		 */
		maintenancePreviousCommit: text('maintenance_previous_commit'),
		/** Registered worker that was authenticated and capacity-claimed for this attempt. */
		workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
		/**
		 * The SWARM user who owns the worker this attempt was dispatched to — the
		 * "whose worker produced this?" half of the attribution record (ADR-004 §4,
		 * issue #398), taken from `DispatchSelection.ownerUserId`. Stored rather than
		 * joined through `workers.owner_user_id` so the attribution survives the
		 * worker row being removed (`worker_id` is `ON DELETE SET NULL`). Nullable:
		 * an unfederated run (no worker enrolled in the project) resolves no
		 * selection and records no worker at all, as does every pre-existing row.
		 */
		workerUserId: uuid('worker_user_id').references(() => users.id, { onDelete: 'set null' }),
		/** Session fencing token used to bind this attempt to that worker host. */
		workerFencingToken: bigint('worker_fencing_token', { mode: 'number' }),
		engine: text('engine'),
		model: text('model'),
		/**
		 * The explicitly requested normalized reasoning level for this attempt
		 * (`src/harness/models.ts`, issue #180). Nullable: null means "Default" —
		 * no reasoning was configured, so the CLI/model used its own default.
		 */
		reasoning: text('reasoning'),
		status: text('status').notNull().default('running'),
		/**
		 * The formal verdict a completed Review run submitted (`REVIEW_VERDICTS`,
		 * `src/pipeline/review.ts` — `approve` or `request-changes`), issue #218.
		 * Rows written before issue #470 can also hold the retired `comment`
		 * verdict; nothing produces one any more, but they stay readable.
		 * Persisted so the runs list can show the review's actual outcome
		 * instead of a generic "Completed". Nullable: only Review runs that
		 * submitted a review set it — every other phase, and any pre-existing row,
		 * leaves it null. Cleared on a retry ({@link resetRunToRunning}) so a
		 * re-running review never shows a stale verdict.
		 */
		reviewVerdict: text('review_verdict'),
		/**
		 * This Review run's slot number in the review-verdict safety-cap ledger
		 * (`review_verdicts`, issue #235) — 1 (initial review) or 2–3 (the two
		 * permitted re-reviews). Nullable: only a completed Review run whose
		 * verdict was recorded in the ledger sets it; every other phase, and any
		 * pre-existing row, leaves it null. Cleared on a retry alongside
		 * `reviewVerdict` ({@link resetRunToRunning}).
		 */
		reviewOrdinal: integer('review_ordinal'),
		/**
		 * The review-automation outcome for a completed Review run — currently only
		 * `manual-intervention-required`, set when this run submitted the last
		 * `request-changes` verdict the cap allows, so Respond-to-review stops the
		 * automatic cycle instead of dispatching a further review. Nullable: every
		 * other outcome (approvals, the first verdict, non-Review phases) leaves it
		 * null. Cleared on a retry alongside `reviewVerdict`.
		 */
		reviewAutomationOutcome: text('review_automation_outcome'),
		/**
		 * The fold-in declaration a completed Review run made (issue #953) — the
		 * split siblings whose whole scope the reviewer traced through the reviewed
		 * pull request's diff, each with its issue URL, human reference, and the
		 * evidence for the claim. Nullable: only a Review run that declared one sets
		 * it, which is essentially never; every other phase, every ordinary review,
		 * and every pre-existing row leaves it null. Cleared on a retry alongside
		 * `reviewVerdict` ({@link resetRunToRunning}), so a re-running review never
		 * shows a declaration the fresh pass has not (yet) restated.
		 */
		reviewAbsorbed: jsonb('review_absorbed').$type<ReviewAbsorbed[]>(),
		/**
		 * Which successful outcome a completed Resolve problem run's report named
		 * (issue #1462) — `resolved`, `already-resolved` or `handed-off` (the agent
		 * diagnosed the situation and a person must act). The run stays `completed`
		 * either way; this column is what tells a hand-off to a person apart from a
		 * resolution. Nullable: every other phase, every failed attempt and every
		 * pre-existing row leaves it null. Cleared on a retry
		 * ({@link resetRunToRunning}), so a re-running attempt never shows a previous
		 * attempt's outcome.
		 */
		resolveProblemOutcome: text('resolve_problem_outcome').$type<ResolveProblemOutcome>(),
		/**
		 * What a completed Respond-to-CI `no-fix` run found (issue #1488) — the cause
		 * the CI agent attributed the failure to (`pull-request`, `base-branch`,
		 * `environment`, `flaky`, or `null` when it named none), the failing tests and
		 * its explanation truncated, keyed on the head the run was dispatched on
		 * (`findCiDiagnosisForHead`). Nullable: every other phase, every `fixed` run,
		 * every failed attempt and every pre-existing row leaves it null. Cleared on a
		 * retry ({@link resetRunToRunning}), so a re-running attempt never shows a
		 * previous attempt's diagnosis.
		 */
		ciDiagnosis: jsonb('ci_diagnosis').$type<CiDiagnosis>(),
		/**
		 * Provider-neutral merge-automation outcome for this Review run's approval
		 * (`src/scm/merge.ts`; written by the durable merge dispatch,
		 * `src/worker/merge-automation.ts`, issue #292) — one of
		 * `MergePullRequestOutcome['status']` (`merged`/`not-ready`/`not-eligible`/
		 * `policy-blocked`/`unsupported`/`provider-error`) or one of the two
		 * budget exhaustions — `retry-exhausted` once the dispatch's bounded retry
		 * budget is spent while still `not-ready`, `provider-error-exhausted` once it
		 * is spent against a provider that kept failing (issue #923). A bare
		 * `provider-error` is a *transient* record since then: an attempt failed and a
		 * retry is scheduled. Nullable: only a Review run whose verdict was `approve`
		 * with merge automation enabled ever sets it. Cleared on a retry
		 * alongside `reviewVerdict`.
		 */
		reviewMergeOutcome: text('review_merge_outcome'),
		/** Human-readable detail for `reviewMergeOutcome` — always set alongside it. */
		reviewMergeMessage: text('review_merge_message'),
		/**
		 * The merge dispatch attempt the current `reviewMergeOutcome` was written
		 * by (0 = the dispatch's first attempt). Lets a worker restart resume
		 * attempt numbering instead of restarting the backoff schedule from
		 * scratch.
		 */
		reviewMergeAttempt: integer('review_merge_attempt'),
		/**
		 * The head SHA the current `reviewMergeOutcome` generation covers. An
		 * attempt's write is only accepted while this still matches the
		 * generation it was scheduled for (`updateReviewMergeOutcome`), so a
		 * stale attempt left over from a superseded review (e.g. after a
		 * retried Review re-submits) can't clobber a newer outcome.
		 */
		reviewMergeApprovedHeadSha: text('review_merge_approved_head_sha'),
		/**
		 * The head merge automation brought up to date whose failed checks SWARM
		 * re-ran once before handing its red to Respond-to-CI (issue #1433,
		 * `src/dispatch/updated-head-checks-rerun.ts`). The bound on that re-run:
		 * claimed by a conditional update that fires only while it differs from
		 * {@link reviewMergeApprovedHeadSha}, so each head the run's merge advanced
		 * onto gets one automatic re-run, however many red events reach it — and a
		 * later base update onto a fresh head gets its own. Nullable: only an
		 * approving Review run whose merge produced a red head sets it.
		 */
		reviewMergeChecksRerunHeadSha: text('review_merge_checks_rerun_head_sha'),
		/** When the re-run {@link reviewMergeChecksRerunHeadSha} records was requested — read by its settle window. */
		reviewMergeChecksRerunAt: timestamp('review_merge_checks_rerun_at'),
		/**
		 * When this Review run's approval was superseded by the pull request's head
		 * moving after the review (issue #1079) — most often a Resolve-conflicts
		 * merge of a fast-moving base — so it spent no `REVIEW_VERDICT_CAP` slot and
		 * counted against `REVIEW_SUPERSEDED_CAP` instead. The run-row copy of the
		 * ledger's own `review_verdicts.superseded_at`, written by the same
		 * merge-dispatch branch (`src/worker/merge-automation.ts`) so the runs list
		 * can show it without a ledger read per row. Nullable: every run that was
		 * not superseded, and every pre-existing row, leaves it null. Cleared on a
		 * retry alongside `reviewVerdict` ({@link resetRunToRunning}), since a
		 * re-running review has not (yet) been superseded.
		 */
		reviewSupersededAt: timestamp('review_superseded_at'),
		exitCode: integer('exit_code'),
		timedOut: boolean('timed_out').notNull().default(false),
		error: text('error'),
		startedAt: timestamp('started_at').defaultNow().notNull(),
		completedAt: timestamp('completed_at'),
		nextRetryAt: timestamp('next_retry_at'),
		durationMs: integer('duration_ms'),
		/**
		 * Stored agent timeout (issue #165 review), capture the effective timeout
		 * in milliseconds for this attempt to accurately reconcile stale runs.
		 */
		timeoutMs: integer('timeout_ms'),
		/**
		 * Per-run token usage (issue #138), reported by the agent CLI where it
		 * exposes one — nullable: unsupported CLIs (`antigravity`/`codex`, until a
		 * follow-up task) and every pre-existing run have none.
		 */
		usage: jsonb('usage').$type<AgentUsage>(),
		// Retained solely to preserve historical run data from the removed delegation feature.
		delegations: jsonb('delegations'),
		/**
		 * Persisted SwarmJob payload (issue #152) to allow retrying terminally
		 * failed runs. Nullable for backward compatibility.
		 */
		jobPayload: jsonb('job_payload').$type<SwarmJob>(),
		/**
		 * Structured scope declaration persisted from a completed normal Planning
		 * run. Nullable for older rows, non-Planning runs, and preplanned children.
		 */
		planningScope: jsonb('planning_scope').$type<ProposedScope>(),
		/**
		 * Evidence-based explanation for a terminal failure. The raw `error` stays
		 * separate so the dashboard can show both the recovery guidance and detail.
		 */
		failureDiagnosis: jsonb('failure_diagnosis').$type<FailureDiagnosis>(),
		/** Claude Code session handle used to continue a deferred PM phase. */
		agentSessionId: uuid('agent_session_id'),
		/**
		 * The Tier 2 checkpoint hand-off this run was settled `checkpointed` with
		 * (`docs/CHECKPOINTS.md`, issue #503) — the parsed `swarm_checkpoint.json` the
		 * stopped agent left in its worktree. Stored on the row, not read back off
		 * disk, so the API and dashboard can show the recorded remainder without
		 * reaching into a (possibly remote) worker's filesystem. Nullable: only a
		 * `checkpointed` settle writes one, and it survives an ordinary retry as the
		 * record of what the current attempt was seeded from — "Reset & restart"
		 * ({@link clearRunRecovery}) clears it.
		 */
		checkpoint: jsonb('checkpoint').$type<Checkpoint>(),
		/**
		 * How many times this run has already been continued from a checkpoint. The
		 * ceiling on the Tier 2 fallback: once it reaches the project's
		 * `pipeline.maxContinuations`, the next timeout or stall fails terminally
		 * ("continuation ceiling reached") instead of handing off again; a usage-limit
		 * stop is never charged (issue #1219). Deliberately
		 * **not** cleared by a retry ({@link resetRunToRunning}) — that would unbound
		 * the loop — only by "Reset & restart" ({@link clearRunRecovery}).
		 */
		continuationCount: integer('continuation_count').notNull().default(0),
		/**
		 * How many of {@link continuationCount}'s continuations were granted on a stop
		 * whose checkpoint advanced over the previous one (issue #1256,
		 * `checkpointAdvanced`). Written, and cleared, exactly as `continuationCount` is.
		 */
		continuationProgressCount: integer('continuation_progress_count').notNull().default(0),
		/**
		 * How many consecutive charged stops left a checkpoint without progress (issue
		 * #1256). A progressing stop resets it to `0`; once it reaches the project's
		 * `pipeline.maxContinuationsWithoutProgress` the run fails terminally
		 * ("continuation stalled"). Written, and cleared, exactly as `continuationCount` is.
		 */
		continuationNoProgressStreak: integer('continuation_no_progress_streak').notNull().default(0),
		outputBytes: integer('output_bytes').notNull().default(0),
		outputTruncated: boolean('output_truncated').notNull().default(false),
		recovery: jsonb('recovery').$type<{
			/**
			 * Optional since issue #567: the two machine-location facts below are
			 * recorded on runs that have no recovery *state* at all — a `deferred` or
			 * `checkpointed` run preserves a checkout without ever writing one.
			 */
			state?: 'preserved' | 'recovered' | 'blocked';
			// Kept in sync with `BlockedRecoveryReason` (`src/worktree/reclaim.ts`).
			// `resumable-owner` (issue #367) marks a collision blocked because a
			// resumable deferred/failed run still pins the checkout;
			// `checkpoint-divergent` (issue #502) marks a Tier 2 continuation blocked
			// because the checkpoint no longer describes the checkout. Widening this
			// union needs no SQL migration — the column is free-form `jsonb`.
			blockedReason?:
				| 'dirty'
				| 'unpushed'
				| 'live-leased'
				| 'missing-validation'
				| 'resumable-owner'
				| 'checkpoint-divergent';
			agentSessionId?: string | null;
			/**
			 * The worker whose machine holds this run's **preserved checkout** (issue
			 * #567) — recorded at the settle that preserved it
			 * ({@link recordRunPreservedWorker}), from the attempt's own `worker_id`.
			 *
			 * It lives here rather than being read back off `worker_id` because that
			 * column is the *last attempt's* worker and is overwritten at every bind:
			 * once a continuation re-binds the run to another machine, the location of
			 * the surviving checkout would be unrecoverable. A checkpoint, a resumable
			 * session, and a delivery sidecar are all machine-local, so a continuation
			 * that lands anywhere else silently redoes the work — which is exactly what
			 * this pins against (`src/worker/eligibility-gate.ts`).
			 *
			 * Survives a re-bind ({@link resetRunToRunning} carries it forward onto the
			 * `recovered` record the next attempt writes) and is dropped only when the
			 * run stops recovering: a fresh, non-recovery attempt, or the operator's
			 * "Reset & restart" ({@link clearRunRecovery}).
			 */
			preservedWorkerId?: string | null;
			/**
			 * The machine whose preserved checkout an operator deliberately **discarded**
			 * (issue #567) — written by "Reset & restart" ({@link clearRunRecovery}) from
			 * the `preservedWorkerId` it just cleared.
			 *
			 * The durable record that this run started over rather than continued, which
			 * nothing said before. Unlike every other field here it is a historical fact
			 * about the row rather than live recovery state, so it is the one key a fresh
			 * attempt's recovery rewrite does not clear.
			 */
			abandonedWorkerId?: string | null;
			/**
			 * The machines that failed to obtain a commit this run's checkout has to be
			 * detached at (issue #1018) — appended by
			 * {@link recordRunCommitUnavailableWorker} from the attempt's own `worker_id`.
			 *
			 * A third machine-location fact, beside the two above and for the same reason
			 * they are here: selection is deterministic (the roster is walked in the
			 * project's configured order and the first eligible machine wins), so nothing
			 * recorded that *this* worker had just failed this dispatch, and every retry
			 * went back to the machine whose clone could not serve the commit. The
			 * dispatch gate reads this as a **preference**, not a ban — it re-admits the
			 * listed machines when they are all that is eligible, which is what bounds a
			 * commit no worker can fetch to the ordinary retry budget instead of a walk
			 * around the roster forever.
			 *
			 * A historical fact about the row rather than live recovery state, so — like
			 * `abandonedWorkerId` — it survives even the `null` recovery write a fresh
			 * attempt makes, and is forgiven only by "Reset & restart"
			 * ({@link clearRunRecovery}).
			 */
			commitUnavailableWorkerIds?: string[] | null;
			/**
			 * The machines whose transport session was lost while running this run, and
			 * did not return within the grace (issue #1075) — appended by
			 * {@link recordRunTransportLostWorker} from the attempt's own `worker_id`.
			 *
			 * Read by the dispatch gate together with `commitUnavailableWorkerIds`, on the
			 * same terms: a **preference**, never a ban, so the automatic retry starts on a
			 * different eligible machine when there is one and goes back to the lost one
			 * when it is all that is eligible. Sticky and forgiven exactly as that list is.
			 */
			transportLostWorkerIds?: string[] | null;
			/**
			 * The machine whose late `succeeded` result settled this run after its
			 * transport had been lost (issue #1076) — written by
			 * {@link recordRunLateResultAccepted} when the result is adopted into the
			 * run's scheduled automatic retry. A historical fact, sticky like
			 * `abandonedWorkerId`, and what the run detail names.
			 */
			lateResultAcceptedFromWorkerId?: string | null;
		}>(),
		/**
		 * This run's recorded cancellation origin (issue #308), mirroring
		 * `CancellationOrigin` (`src/queue/cancellation.ts`). Nullable: only a
		 * `failed` run an operator stopped on purpose has one — the dashboard/API
		 * `terminate` action, a board move to Backlog (issue #1451), or a queued
		 * board-driven phase a board move retired (`board-move`, issue #1482). Its
		 * presence is what makes a `failed` run read **Canceled** and count as
		 * `cancelled` rather than as a failure — a marker-only (external/
		 * unknown) cancellation, a run never cancelled, and every pre-existing row
		 * leave it null. Cleared on a retry alongside the other terminal-outcome
		 * columns ({@link resetRunToRunning}) so a re-run never inherits a stale
		 * origin from a prior cancelled attempt.
		 */
		cancellation: jsonb('cancellation').$type<CancellationOrigin>(),
		/**
		 * When a Reset & restart of this run last began its destructive steps (issue
		 * #1210, `src/dispatch/run-reset.ts`). A Reset of a run with no active dispatch
		 * writes nothing else before it creates the replacement, so this is the mark
		 * the reconciler's periodic orphan backfill keys its settle grace on to stay
		 * out of that window. Never cleared: it only ever matters while it is fresh.
		 */
		resetStartedAt: timestamp('reset_started_at'),
		/**
		 * What an operator asked for that the run's **next** attempt will execute
		 * (issue #1400) — `'reset'` for Reset & restart, `'retry'` for Retry now —
		 * and when they asked. Written by those two actions and consumed (cleared) by
		 * the attempt that runs it ({@link runAttempts}), so the attempt history says
		 * which attempt an operator started and the run row never carries the marker
		 * past it. Null when nothing is pending.
		 */
		nextAttemptTrigger: text('next_attempt_trigger').$type<RunAttemptOperatorTrigger>(),
		nextAttemptRequestedAt: timestamp('next_attempt_requested_at'),
		/**
		 * The failed run this run is a **Resolve problem** attempt for (issue #1395) —
		 * set only on a `resolve-problem` run, from the dispatch that named the failed
		 * run, and read back by the failed run's own detail to list its attempts.
		 * `ON DELETE SET NULL`: deleting the failed run must not take the record of
		 * what was tried for it down with it. Null for every other run.
		 */
		resolvesRunId: uuid('resolves_run_id').references((): AnyPgColumn => runs.id, {
			onDelete: 'set null',
		}),
	},
	(table) => [
		index('idx_runs_project_id').on(table.projectId),
		index('idx_runs_status').on(table.status),
		index('idx_runs_started_at').on(table.startedAt),
		index('idx_runs_worker_id').on(table.workerId),
		index('idx_runs_resolves_run_id').on(table.resolvesRunId),
		// Partial: only a maintenance run carries a request id, and a pipeline run's
		// NULL must not be constrained at all (issue #971).
		uniqueIndex('idx_runs_maintenance_request')
			.on(table.maintenanceRequestId)
			.where(sql`${table.kind} <> 'pipeline'`),
	],
);

export const runLogs = pgTable('run_logs', {
	id: uuid('id').primaryKey().defaultRandom(),
	runId: uuid('run_id')
		.notNull()
		.unique()
		.references(() => runs.id, { onDelete: 'cascade' }),
	stdout: text('stdout'),
	stderr: text('stderr'),
});

/** How an attempt came to run: the pipeline on its own, or an operator's action. */
export type RunAttemptTrigger = 'automatic' | RunAttemptOperatorTrigger;
export type RunAttemptOperatorTrigger = 'reset' | 'retry';

/**
 * One execution attempt of a run (issue #1400): each time a dispatch of the run is
 * bound to a worker and its phase is started, whether it is the first attempt, an
 * automatic retry, a Reset & restart or a Retry now.
 *
 * Append-only history, because the `runs` row is not one: a retry resets it
 * ({@link resetRunToRunning}), overwriting the worker, CLI, start time and error the
 * previous attempt recorded, and `dispatches` rows are reopened and re-claimed
 * across attempts, so neither can say afterwards which attempt failed how. An
 * attempt is opened when a worker is bound and the run is set running for it, and
 * closed with a copy of the run's outcome columns the moment the run leaves
 * `running`; a pre-run wait (a dispatch deferred before any worker was selected) is
 * not an attempt and records none.
 *
 * `dispatch_id` deliberately has no foreign key: the history must outlive a pruned
 * dispatch row, exactly as the attempt's own output does.
 */
export const runAttempts = pgTable(
	'run_attempts',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		runId: uuid('run_id')
			.notNull()
			.references(() => runs.id, { onDelete: 'cascade' }),
		/** 1-based position of this attempt within its run. */
		seq: integer('seq').notNull(),
		dispatchId: uuid('dispatch_id'),
		trigger: text('trigger').$type<RunAttemptTrigger>().notNull().default('automatic'),
		/** When the operator asked for this attempt; null for an automatic one. */
		requestedAt: timestamp('requested_at'),
		workerId: uuid('worker_id').references(() => workers.id, { onDelete: 'set null' }),
		engine: text('engine'),
		model: text('model'),
		startedAt: timestamp('started_at').defaultNow().notNull(),
		/** Null while the attempt is executing. */
		endedAt: timestamp('ended_at'),
		/**
		 * The run status this attempt ended in (`completed`, `failed`, `deferred`,
		 * `checkpointed`), or `superseded` when a later attempt started before this
		 * one recorded any outcome. Null while executing.
		 */
		outcome: text('outcome'),
		error: text('error'),
		failureDiagnosis: jsonb('failure_diagnosis').$type<FailureDiagnosis>(),
		/** The retry a deferred attempt was scheduled for. */
		nextRetryAt: timestamp('next_retry_at'),
		exitCode: integer('exit_code'),
		/**
		 * This attempt's share of the output it streamed. The retention cap applies per
		 * attempt, so an attempt that floods it cannot silence the next one.
		 */
		outputBytes: integer('output_bytes').notNull().default(0),
		outputTruncated: boolean('output_truncated').notNull().default(false),
	},
	(table) => [uniqueIndex('uq_run_attempts_run_seq').on(table.runId, table.seq)],
);

export const runOutputEvents = pgTable(
	'run_output_events',
	{
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		runId: uuid('run_id')
			.notNull()
			.references(() => runs.id, { onDelete: 'cascade' }),
		/**
		 * The attempt that produced this line (issue #1400). Null for a line written
		 * before attempts were recorded, or one no attempt could be matched to.
		 */
		attemptId: uuid('attempt_id').references(() => runAttempts.id, { onDelete: 'set null' }),
		stream: text('stream').$type<'stdout' | 'stderr'>().notNull(),
		content: text('content').notNull(),
		emittedAt: timestamp('emitted_at').defaultNow().notNull(),
	},
	(table) => [
		index('idx_run_output_events_cursor').on(table.runId, table.id),
		index('idx_run_output_events_attempt').on(table.runId, table.attemptId, table.id),
	],
);
