/**
 * Agent-run history persistence — mirrors the plain-function shape of
 * `projectsRepository.ts` (one `getDb()` per call, no class), trimmed to
 * SWARM's single-user scope (ai/ARCHITECTURE.md "Single-user scope"). This is
 * layer 1 of the "agent-run history" feature (issue #102): the worker records
 * one `runs` row per agent-CLI invocation and, on failure, one `run_logs` row
 * with the captured stdout/stderr. The tRPC API and dashboard UI that read
 * these are follow-up issues.
 *
 * A `runs` row is a flat record of a single pipeline-phase run — there is no
 * join against a work-item cache (SWARM has none; the UI links out via
 * `taskId` + `phase`). Writes here are best-effort from the worker's point of
 * view: a DB hiccup must never fail an actual pipeline run (`consumer.ts`).
 */

import { randomUUID } from 'node:crypto';
import {
	type AnyColumn,
	and,
	asc,
	count,
	countDistinct,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	ne,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AgentCli } from '../../harness/agent-cli.js';
import type { AgentUsage } from '../../harness/usage.js';
import { isRestartingUpdateStatus } from '../../identity/worker-update-rollout.js';
import type { WorkerUpdateStatus } from '../../lib/build-identity.js';
import type { Checkpoint } from '../../pipeline/checkpoint.js';
import type { ProposedScope } from '../../pipeline/planning.js';
import type { ResolveProblemOutcome } from '../../pipeline/resolve-problem.js';
import type { ReviewAutomationOutcome, ReviewVerdict } from '../../pipeline/review.js';
import { BOARD_DRIVEN_PHASES } from '../../pm/pipeline.js';
import type { CancellationOrigin } from '../../queue/cancellation.js';
import type { SwarmJob } from '../../queue/jobs.js';
import type { CiDiagnosis } from '../../scm/ci-diagnosis.js';
import type { ReviewAbsorbed } from '../../scm/delivery.js';
import type { TriggerPhase } from '../../triggers/types.js';
import {
	diagnoseFailure,
	type FailureDiagnosis,
	OPERATOR_HANDOFF_DIAGNOSIS_KINDS,
	type OperatorHandoffDiagnosisKind,
} from '../../worker/failure-diagnosis.js';
import { getDb } from '../client.js';
import { dispatches } from '../schema/dispatches.js';
import { runAttempts, runLogs, runOutputEvents, runs } from '../schema/runs.js';
import {
	closeSettledRunAttempts,
	type RunOutputSource,
	resolveOutputAttempt,
} from './runAttemptsRepository.js';

export const MAX_RUN_OUTPUT_BYTES = 5_000_000;
export const RUN_OUTPUT_PAGE_SIZE = 200;

export interface RunOutputEventInput {
	stream: 'stdout' | 'stderr';
	content: string;
	emittedAt: Date;
}

export type RunRow = typeof runs.$inferSelect;

/**
 * A run's terminal state — everything but the initial `running`.
 *
 * `checkpointed` (issue #503) is a *second* retry-pending state alongside
 * `deferred`, not a terminal one: the run stopped involuntarily, native session
 * resume could not serve it, and its preserved checkout carries a Tier 2 checkpoint
 * the enqueued continuation will pick up (`docs/CHECKPOINTS.md`). It differs from
 * `deferred` in exactly one way that matters to queries — it deliberately holds no
 * `agentSessionId` — so anything keying retry-pendingness on that column has to name
 * the status instead (see {@link hasResumableDeferredRun}).
 */
export type RunStatus = 'running' | 'completed' | 'failed' | 'deferred' | 'checkpointed';

/** The retry-pending statuses: a run that has settled but is waiting on a scheduled continuation. */
export const RETRY_PENDING_RUN_STATUSES = ['deferred', 'checkpointed'] as const;

/**
 * Every status a run can still be *moved off* — `running` plus the two
 * retry-pending ones. The complement is `completed`/`failed`, the two a run only
 * ever reaches once, so this is the guard a settle that must not rewrite a
 * finished run keys on (issue #909's board-phase retirement).
 */
export const UNSETTLED_RUN_STATUSES = ['running', ...RETRY_PENDING_RUN_STATUSES] as const;

/** Whether a stored status string is one of {@link RETRY_PENDING_RUN_STATUSES}. */
export function isRetryPendingStatus(
	status: string,
): status is (typeof RETRY_PENDING_RUN_STATUSES)[number] {
	return (RETRY_PENDING_RUN_STATUSES as readonly string[]).includes(status);
}

/** A phase run against a repository — everything the pipeline dispatches. */
export const PIPELINE_RUN_KIND = 'pipeline';
/** Moving one machine's SWARM install root to a new build (issue #971). */
export const WORKER_UPDATE_RUN_KIND = 'worker-update';

/**
 * What kind of work a `runs` row records — the `kind` column's vocabulary
 * (`../schema/runs.ts`, issue #971). One value for pipeline work and one per kind
 * of machine maintenance, so a reader keeps maintenance out by naming the kind it
 * wants rather than by testing a null coordinate.
 */
export type RunKind = typeof PIPELINE_RUN_KIND | typeof WORKER_UPDATE_RUN_KIND;

/**
 * The `phase` a worker-update run records. Deliberately the kind's own name: the
 * column has always been free text, and a maintenance run has no `TriggerPhase` to
 * borrow — see the column's own comment for why `kind`, not this, is what a reader
 * discriminates on.
 */
export const WORKER_UPDATE_RUN_PHASE = 'worker-update';

/**
 * The phase a Resolve problem run records (issue #1395) — a pipeline run, but not
 * ticket work, so the task-level read models below leave it out by name.
 */
export const RESOLVE_PROBLEM_PHASE = 'resolve-problem' satisfies TriggerPhase;

/**
 * How long a worker-update run may stay `running` before the periodic stale sweep
 * ({@link failStaleRunningRuns}) settles it. Written into `timeout_ms` so the
 * settle-of-last-resort that already exists covers this run too, rather than a
 * second reaper being added for it.
 *
 * Generous on purpose: the daemon waits for its own in-flight phases before it
 * applies anything, and a machine asked while offline is pushed the request only
 * on its next connection. A machine that does answer later corrects the row — see
 * {@link settleWorkerUpdateRun}.
 */
export const WORKER_UPDATE_RUN_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * A run whose coordinates are the ones a phase-against-a-worktree needs. The
 * nullable `repository`/`task_id` (issue #971) are what make the compiler ask every
 * such path to decide about a maintenance run; this is the narrowing it decides
 * *with*, once it has refused one.
 */
export type PipelineRunRow = RunRow & { repository: string; taskId: string };

/** Whether this row is pipeline work — see {@link PipelineRunRow}. */
export function isPipelineRun(run: RunRow): run is PipelineRunRow {
	return run.kind === PIPELINE_RUN_KIND && run.repository !== null && run.taskId !== null;
}

export interface CreateRunInput {
	projectId: string;
	/**
	 * The repository this run acts on (`owner/repo`) — recorded on the row rather
	 * than derived from the project later (issue #683). Required: the dispatcher is
	 * the party that knows which repository the work is for, so a run is never
	 * created without stating it.
	 */
	repository: string;
	taskId: string;
	phase: TriggerPhase;
	workerId?: string;
	/**
	 * The SWARM user who owns `workerId` (`DispatchSelection.ownerUserId`) —
	 * persisted alongside the worker as the attribution record's user half
	 * (ADR-004 §4, issue #398). Omitted for an unfederated run, which resolves no
	 * worker at all.
	 */
	workerUserId?: string;
	workerFencingToken?: number;
	workItemId?: string;
	workItemTitle?: string;
	workItemUrl?: string;
	prNumber?: string;
	prTitle?: string;
	/**
	 * The effective CLI this run will launch (project phase config plus any job
	 * override, coded default otherwise), persisted at creation so the dashboard
	 * shows it while the run is still `running` (issue #169). Finalization
	 * confirms/updates it from what actually ran.
	 */
	engine?: AgentCli;
	model?: string;
	/** Explicitly requested reasoning level; null/undefined = CLI default (issue #180). */
	reasoning?: string;
	timeoutMs?: number;
	jobPayload?: SwarmJob;
	/**
	 * The failed run a Resolve problem run is an attempt for (issue #1395) —
	 * `runs.resolves_run_id`. Set only for that phase.
	 */
	resolvesRunId?: string;
}

/** Insert a `running` row (the default status); returns the new row's id. */
export async function createRun(input: CreateRunInput): Promise<string> {
	const id = randomUUID();
	const rows = await getDb()
		.insert(runs)
		.values({
			id,
			projectId: input.projectId,
			repository: input.repository,
			taskId: input.taskId,
			phase: input.phase,
			workerId: input.workerId,
			workerUserId: input.workerUserId,
			workerFencingToken: input.workerFencingToken,
			workItemId: input.workItemId,
			workItemTitle: input.workItemTitle,
			workItemUrl: input.workItemUrl,
			prNumber: input.prNumber,
			prTitle: input.prTitle,
			engine: input.engine,
			model: input.model,
			reasoning: input.reasoning,
			timeoutMs: input.timeoutMs,
			jobPayload: input.jobPayload,
			agentSessionId: id,
			resolvesRunId: input.resolvesRunId,
		})
		.returning({ id: runs.id });
	return rows[0].id;
}

/**
 * The narrow input for {@link createFailedRun} — deliberately not
 * {@link CreateRunInput}: a run that never launched an agent has no engine,
 * model, reasoning, timeout, or worker to record, and stating them would invite
 * a caller to invent them.
 */
export interface CreateFailedRunInput {
	projectId: string;
	/** The repository this abandoned work was for (`owner/repo`) — see {@link CreateRunInput.repository}. */
	repository: string;
	taskId: string;
	phase: TriggerPhase;
	/** Why the work was abandoned — the operator-facing text the runs list renders. */
	error: string;
	prNumber?: string;
	/** The payload a "Retry now" on this row rebuilds its dispatch from. */
	jobPayload?: SwarmJob;
	/**
	 * The operator-facing headline of the abandonment, when it has one (issue
	 * #1203) — its `kind` is the recorded fact the WIP read model classifies on.
	 */
	failureDiagnosis?: FailureDiagnosis;
}

/**
 * Insert a run row that is **terminal from the start** (issue #742): one `failed`
 * row recording work SWARM abandoned before any agent ran, so an operator asking
 * "why did this stop?" finds the answer in the runs list rather than in worker
 * logs — and finds it in SWARM's own Postgres, which survives the source-control
 * provider that caused the give-up being unreachable.
 *
 * Deliberately one write rather than {@link createRun} + {@link failRunFromStatus}:
 * that pair passes through a `running` row holding an `agentSessionId`, and losing
 * its second half to the same outage that caused the give-up would strand a task
 * that looks live ({@link hasLiveRunForTask}) and resumable
 * ({@link hasResumableDeferredRun}) with nothing behind it. The column is left null
 * here for the same reason: there is no session to resume.
 *
 * `work_item_id` is deliberately never written — it is the *board card* link
 * ({@link findBoardItemIdForTask}), and a PR number recorded there would answer a
 * later phase's card lookup with a value no board ever issued.
 *
 * Returns the new row's id.
 */
export async function createFailedRun(input: CreateFailedRunInput): Promise<string> {
	const rows = await getDb()
		.insert(runs)
		.values({
			projectId: input.projectId,
			repository: input.repository,
			taskId: input.taskId,
			phase: input.phase,
			prNumber: input.prNumber,
			jobPayload: input.jobPayload,
			status: 'failed',
			error: input.error,
			failureDiagnosis: input.failureDiagnosis,
			completedAt: new Date(),
		})
		.returning({ id: runs.id });
	return rows[0].id;
}

/**
 * The executor the three maintenance-run writers take, so `workersRepository` can
 * call them inside the transaction that writes the `workers` row and the request
 * and its run can never exist without one another.
 *
 * Deliberately not {@link countRunningRunsForProject}'s `Pick<…, 'select'>`: that
 * one threads a *read* into a transaction, and these three write.
 */
type RunWriteExecutor = Pick<ReturnType<typeof getDb>, 'insert' | 'update'>;

/**
 * The same executor widened with `select`, for {@link findWorkerUpdateRunIdByRequestId}
 * — the one maintenance-run *read* that has to join the caller's transaction, because
 * what it answers decides whether that transaction writes a run.
 */
type RunReadWriteExecutor = RunWriteExecutor & Pick<ReturnType<typeof getDb>, 'select'>;

export interface CreateWorkerUpdateRunInput {
	/** The project the machine is enrolled in — what the run hangs off (issue #971). */
	projectId: string;
	workerId: string;
	/** The machine's owner, the `worker_user_id` half of the attribution record. */
	workerUserId: string;
	/** `workers.update_request_id` — the key the machine's report settles this run by. */
	requestId: string;
	/** The build this run is moving its machine to. */
	target: string;
	/**
	 * The machine's display name as it stands now, stored on the row so the run still
	 * says which machine it was about once that machine is retired
	 * (`runs.maintenance_machine`).
	 */
	machine: string;
}

/**
 * Insert the `running` run that records one machine being asked to move to a build
 * (issue #971) — the row that makes an update visible in the runs list rather than
 * only as an outcome word on `swarm workers list`. Returns the new row's id.
 *
 * Everything a pipeline run carries and this does not is left null deliberately:
 * no `repository` or `task_id` (it acts on no repository and provisions no
 * worktree), no `job_payload` (there is no phase to re-dispatch), no `work_item_id`
 * or `pr_number` (it names no board card and no pull request), and — unlike
 * {@link createRun}, which seeds one — **no `agent_session_id`**, because there is
 * no agent session to resume.
 *
 * `timeout_ms` is {@link WORKER_UPDATE_RUN_TIMEOUT_MS} so the existing stale sweep
 * is what settles a machine that never answers.
 *
 * The machine is recorded **twice**, deliberately: `worker_id` as the live link, and
 * `maintenance_machine` as the name it carried when it was asked. `worker_id` is
 * `ON DELETE SET NULL`, and a machine being retired is exactly when an operator asks
 * what it last did — so without the second the delete would empty the one coordinate
 * this run exists to state.
 */
export async function createWorkerUpdateRun(
	input: CreateWorkerUpdateRunInput,
	db: RunWriteExecutor = getDb(),
): Promise<string> {
	const rows = await db
		.insert(runs)
		.values({
			kind: WORKER_UPDATE_RUN_KIND,
			phase: WORKER_UPDATE_RUN_PHASE,
			status: 'running',
			projectId: input.projectId,
			workerId: input.workerId,
			workerUserId: input.workerUserId,
			maintenanceRequestId: input.requestId,
			maintenanceTarget: input.target,
			maintenanceMachine: input.machine,
			timeoutMs: WORKER_UPDATE_RUN_TIMEOUT_MS,
		})
		.returning({ id: runs.id });
	return rows[0].id;
}

/**
 * Settle any still-`running` worker-update run for this machine, because a later
 * request has replaced it (issue #971).
 *
 * Without it, re-targeting a machine would leave the previous request's run
 * `running` for as long as the stale sweep takes: the daemon's report for that
 * request answers `recorded: false` against the `workers` row and would never close
 * the older run.
 */
export async function supersedeWorkerUpdateRun(
	workerId: string,
	target: string,
	db: RunWriteExecutor = getDb(),
): Promise<void> {
	await db
		.update(runs)
		.set({
			status: 'failed',
			error: `Superseded by a later request to move this machine to ${target}.`,
			completedAt: new Date(),
			durationMs: sql`(EXTRACT(EPOCH FROM (NOW() - ${runs.startedAt})) * 1000)::int`,
		})
		.where(
			and(
				eq(runs.kind, WORKER_UPDATE_RUN_KIND),
				eq(runs.workerId, workerId),
				eq(runs.status, 'running'),
				// A run still `running` because its machine applied and is restarting has
				// been answered (issue #1510): what became of *that* request is decided by
				// the come-back, which a later request does not change.
				isNull(runs.maintenanceOutcome),
			),
		);
}

/**
 * What the control plane knew about a machine when it reported a restart (issue
 * #1510): when the report landed, and the commit it was moving off — the two facts a
 * later come-back is judged against. Omitted, the report is stamped now with no
 * previous commit.
 */
export interface WorkerUpdateReportContext {
	reportedAt: Date;
	previousCommit: string | null;
}

/**
 * Settle the worker-update run the machine's report answers (issue #971), mapping
 * the machine's own vocabulary onto the run's: `already-current` completes it, and
 * `declined`/`refused`/`failed` fail it carrying the machine's prose as the run's
 * `error` — which is where the run detail page already shows a failure.
 *
 * **`applied` and `adopted` do not complete it** (issue #1510). The daemon reports
 * them *before* it exits to restart, so all they prove is that the new build was
 * selected — completing the run on them is what let the Runs list say Completed while
 * the fleet rollout said the same machine never came back. The run stays `running`
 * with `maintenance_outcome = 'restarting'`, the instant of the report and the commit
 * the machine was moving off, and is settled by the come-back — or by giving up on
 * it — through {@link settleWorkerUpdateComeBack}. Both words restart the daemon, so
 * the run treats them alike, exactly as a rollout member does (issue #973).
 *
 * `declined` fails rather than completes on purpose, and still does even though
 * issue #975 removed the per-host opt-in that produced it: a machine on a build
 * predating that change still reports it, "this host has not opted in to
 * self-update" is an actionable reason an operator can do something about (update
 * that machine by hand once), and a `completed` row would say the machine moved.
 *
 * Keyed on `maintenance_request_id` alone — unique per run by the partial index —
 * and, for a final answer, deliberately **not** guarded on the run's current status.
 * The machine's answer is authoritative for the request it names, so a run this
 * control plane had already given up on (superseded above, or reaped by
 * {@link failStaleRunningRuns} while the machine was offline) is *corrected* rather
 * than left saying something that did not happen. A restart report is guarded on the
 * run having no outcome yet: a duplicate is then a no-op, and one arriving after the
 * come-back was already settled cannot reopen it.
 *
 * Returns whether a run exists for the request — `false` when the report names a
 * request no run was ever created for (a request recorded before issue #971, say).
 */
export async function settleWorkerUpdateRun(
	requestId: string,
	status: WorkerUpdateStatus,
	message: string,
	db: RunReadWriteExecutor = getDb(),
	context: WorkerUpdateReportContext = { reportedAt: new Date(), previousCommit: null },
): Promise<boolean> {
	const ofRequest = and(
		eq(runs.kind, WORKER_UPDATE_RUN_KIND),
		eq(runs.maintenanceRequestId, requestId),
	);
	if (isRestartingUpdateStatus(status)) {
		const rows = await db
			.update(runs)
			.set({
				status: 'running',
				error: null,
				completedAt: null,
				durationMs: null,
				maintenanceOutcome: 'restarting',
				maintenanceReportedAt: context.reportedAt,
				maintenancePreviousCommit: context.previousCommit,
			})
			.where(and(ofRequest, isNull(runs.maintenanceOutcome)))
			.returning({ id: runs.id });
		return rows.length > 0 || (await findWorkerUpdateRunIdByRequestId(requestId, db)) !== undefined;
	}
	const current = status === 'already-current';
	const rows = await db
		.update(runs)
		.set({
			status: current ? 'completed' : 'failed',
			error: current ? null : message,
			completedAt: new Date(),
			durationMs: sql`(EXTRACT(EPOCH FROM (NOW() - ${runs.startedAt})) * 1000)::int`,
			maintenanceOutcome: current ? 'already-current' : 'failed',
		})
		.where(ofRequest)
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * A worker-update run still waiting on its machine to come back, or one given up on
 * that a late come-back could still correct (issue #1510) — the columns the come-back
 * verdict (`../../api/worker-update-come-back.ts`) is decided from.
 */
export type WorkerUpdateComeBackRun = Pick<
	RunRow,
	| 'id'
	| 'workerId'
	| 'status'
	| 'maintenanceRequestId'
	| 'maintenanceTarget'
	| 'maintenanceOutcome'
	| 'maintenanceReportedAt'
	| 'maintenancePreviousCommit'
>;

const COME_BACK_RUN_COLUMNS = {
	id: runs.id,
	workerId: runs.workerId,
	status: runs.status,
	maintenanceRequestId: runs.maintenanceRequestId,
	maintenanceTarget: runs.maintenanceTarget,
	maintenanceOutcome: runs.maintenanceOutcome,
	maintenanceReportedAt: runs.maintenanceReportedAt,
	maintenancePreviousCommit: runs.maintenancePreviousCommit,
};

/** Still `running` after a restart report — the come-back has not been decided yet. */
function awaitingComeBack(): SQL {
	return and(
		eq(runs.kind, WORKER_UPDATE_RUN_KIND),
		eq(runs.status, 'running'),
		eq(runs.maintenanceOutcome, 'restarting'),
	) as SQL;
}

/** Given up on as never having come back — still correctable by a late come-back. */
function givenUpOn(): SQL {
	return and(
		eq(runs.kind, WORKER_UPDATE_RUN_KIND),
		eq(runs.status, 'failed'),
		eq(runs.maintenanceOutcome, 'never-came-back'),
	) as SQL;
}

/**
 * This machine's worker-update runs a reconnect could settle (issue #1510): every one
 * still waiting on it to come back, and every one given up on as never having come
 * back, which a come-back on the requested build corrects.
 */
export async function listWorkerUpdateRunsAwaitingComeBack(
	workerId: string,
): Promise<WorkerUpdateComeBackRun[]> {
	return await getDb()
		.select(COME_BACK_RUN_COLUMNS)
		.from(runs)
		.where(and(eq(runs.workerId, workerId), or(awaitingComeBack(), givenUpOn())));
}

/**
 * Every worker-update run whose machine reported a restart before `reportedBefore`
 * and has not been seen to come back (issue #1510) — what the periodic sweep gives up
 * on, whether or not a rollout is waiting on the same machine.
 */
export async function listOverdueRestartingWorkerUpdateRuns(
	reportedBefore: Date,
): Promise<WorkerUpdateComeBackRun[]> {
	return await getDb()
		.select(COME_BACK_RUN_COLUMNS)
		.from(runs)
		.where(and(awaitingComeBack(), lt(runs.maintenanceReportedAt, reportedBefore)));
}

/** How a restart-reported worker-update run ends (issue #1510). */
export type WorkerUpdateComeBackVerdict =
	| { outcome: 'updated' }
	| { outcome: 'never-came-back' | 'failed'; error: string };

/**
 * Settle a worker-update run whose machine reported a restart (issue #1510), by run
 * id or by the request it was created for.
 *
 * `updated` completes a run still waiting **or** one already given up on — a late
 * come-back on the requested build is the truth, and keeping the stale failure is
 * exactly what an operator could not tell apart from a dead machine. The other two
 * verdicts only settle a run still waiting, so a give-up racing a come-back can never
 * overwrite it, and a second give-up is a no-op. Returns whether a run was settled.
 */
export async function settleWorkerUpdateComeBack(
	key: { runId: string } | { requestId: string },
	verdict: WorkerUpdateComeBackVerdict,
): Promise<boolean> {
	const which =
		'runId' in key ? eq(runs.id, key.runId) : eq(runs.maintenanceRequestId, key.requestId);
	const updated = verdict.outcome === 'updated';
	const rows = await getDb()
		.update(runs)
		.set({
			status: updated ? 'completed' : 'failed',
			error: updated ? null : verdict.error,
			completedAt: new Date(),
			durationMs: sql`(EXTRACT(EPOCH FROM (NOW() - ${runs.startedAt})) * 1000)::int`,
			maintenanceOutcome: verdict.outcome,
		})
		.where(and(which, updated ? or(awaitingComeBack(), givenUpOn()) : awaitingComeBack()))
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * The worker-update run a request already has, if any — the read
 * `adoptOutstandingWorkerUpdateRequest` (`./workersRepository.ts`) needs so it links
 * a request's late dispatch to the run that request already created rather than
 * inserting a second one for the same machine.
 *
 * `maintenance_request_id` is unique per run by the partial index, so this is a
 * point lookup.
 */
export async function findWorkerUpdateRunIdByRequestId(
	requestId: string,
	db: RunReadWriteExecutor = getDb(),
): Promise<string | undefined> {
	const rows = await db
		.select({ id: runs.id })
		.from(runs)
		.where(and(eq(runs.kind, WORKER_UPDATE_RUN_KIND), eq(runs.maintenanceRequestId, requestId)))
		.limit(1);
	return rows[0]?.id;
}

/**
 * Whether retention must pin this task's checkout for a resumable deferred run —
 * any phase, any engine (cross-CLI resume). A deferred row that still holds an
 * `agentSessionId` is one the worker intends to resume; pruning its worktree
 * would strip the partial work the resume relies on.
 *
 * A `checkpointed` row (issue #503) pins the checkout just as hard, but cannot be
 * recognised the same way: its whole point is that there is no session to resume,
 * so it deliberately carries a **null** `agentSessionId` and the `isNotNull` clause
 * would exclude it — and pruning it would delete the very working tree its
 * checkpoint describes, turning the continuation into a `checkpoint-divergent`
 * block. Hence the OR: a session id *or* the status itself is evidence of intent.
 *
 * Keyed on `(project, task)` on purpose, like the worktree lease it sits beside
 * (`buildLeaseKey`, `src/worktree/worktree-lease.ts`): a same-numbered task in
 * another repository can only over-retain a checkout, never supply a session or
 * checkpoint (issue #1108).
 */
export async function hasResumableDeferredRun(projectId: string, taskId: string): Promise<boolean> {
	const rows = await getDb()
		.select({ id: runs.id })
		.from(runs)
		.where(
			and(
				// Pipeline work only: a maintenance run pins no checkout and holds no
				// session, and a null `task_id` could never match the `eq` below anyway —
				// stated positively so this reads as the "is this task resumable?" question
				// it is (issue #971).
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.taskId, taskId),
				inArray(runs.status, ['deferred', 'failed', 'checkpointed']),
				or(isNotNull(runs.agentSessionId), eq(runs.status, 'checkpointed')),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** The `runs.recovery` record, named so the sticky-key helpers below can talk about it. */
export type RunRecoveryRecord = NonNullable<typeof runs.$inferSelect.recovery>;

/**
 * The recovery-column write expression, with the two machine-location facts
 * (issue #567) carried across it rather than clobbered.
 *
 * `recovery` is rewritten wholesale on every settle and every re-bind, which is
 * precisely what used to make the location of a preserved checkout unrecoverable.
 * Two keys therefore survive the rewrite:
 *
 * - `preservedWorkerId` — live pin state, so it survives onto *another* recovery
 *   record (the `recovered` one a continuation's re-bind writes) but not a `null`
 *   write, which is the fresh, non-recovery attempt that gives the checkout up.
 * - `abandonedWorkerId` — a historical fact about the row, so it survives even a
 *   `null` write; nothing but a later abandonment replaces it.
 * - `commitUnavailableWorkerIds` — the machines that could not obtain this run's
 *   commit (issue #1018), sticky on the same terms as `abandonedWorkerId`: the
 *   settle that records the failure is followed immediately by the deferral's own
 *   recovery write, and the next attempt's is a `null` one, so anything less sticky
 *   than this would be erased before the retry it exists to steer ever reads it.
 * - `transportLostWorkerIds` — the machines whose transport was lost under this run
 *   (issue #1075), sticky on exactly the same terms and for the same reason.
 * - `lateResultAcceptedFromWorkerId` — the machine whose late result settled this run
 *   (issue #1076), a historical fact like `abandonedWorkerId`: it is written just
 *   before the adopted wake-up resets the row to `running` with a `null` write.
 *
 * Written as one SQL expression so the merge reads the row's current value under
 * the same statement that replaces it — no read-modify-write race with a
 * concurrent settle.
 */
function recoveryWriteSql(next: RunRecoveryRecord | null): SQL {
	const sticky =
		next === null
			? sql`jsonb_build_object(
					'abandonedWorkerId', ${runs.recovery} -> 'abandonedWorkerId',
					'commitUnavailableWorkerIds', ${runs.recovery} -> 'commitUnavailableWorkerIds',
					'transportLostWorkerIds', ${runs.recovery} -> 'transportLostWorkerIds',
					'lateResultAcceptedFromWorkerId', ${runs.recovery} -> 'lateResultAcceptedFromWorkerId'
				)`
			: sql`jsonb_build_object(
					'abandonedWorkerId', ${runs.recovery} -> 'abandonedWorkerId',
					'preservedWorkerId', ${runs.recovery} -> 'preservedWorkerId',
					'commitUnavailableWorkerIds', ${runs.recovery} -> 'commitUnavailableWorkerIds',
					'transportLostWorkerIds', ${runs.recovery} -> 'transportLostWorkerIds',
					'lateResultAcceptedFromWorkerId', ${runs.recovery} -> 'lateResultAcceptedFromWorkerId'
				)`;
	const base = next === null ? sql`'{}'::jsonb` : sql`${JSON.stringify(next)}::jsonb`;
	// `jsonb_strip_nulls` drops the absent sticky keys (`jsonb -> key` is SQL NULL
	// when missing); `nullif` keeps "no record at all" as a real NULL column rather
	// than an empty object, so every `recovery IS NULL` reader is unaffected.
	return sql`nullif(jsonb_strip_nulls(${sticky} || ${base}), '{}'::jsonb)`;
}

export interface CompleteRunInput {
	status: 'completed' | 'failed' | 'deferred' | 'checkpointed';
	engine?: AgentCli;
	exitCode?: number | null;
	timedOut?: boolean;
	/**
	 * Pass explicit `null` to *clear* a previous attempt's message on a settle that
	 * records success without going through {@link resetRunToRunning} first (issue
	 * #815): an omitted field is dropped from the update, so a run finalized as
	 * `completed` straight off a deferral would otherwise keep showing the
	 * rate-limit text that deferral wrote.
	 */
	error?: string | null;
	durationMs?: number;
	nextRetryAt?: Date | null;
	usage?: AgentUsage;
	agentSessionId?: string | null;
	recovery?: typeof runs.$inferSelect.recovery | null;
	/**
	 * The verdict a completed Review run submitted (issue #218). Set only by the
	 * Review phase's success path; omitted (left as-is) for every other phase, so
	 * a non-review finalize never touches the column.
	 */
	reviewVerdict?: ReviewVerdict;
	/**
	 * This Review run's review-verdict safety-cap slot (1…`REVIEW_VERDICT_CAP`,
	 * issue #235). Set
	 * only alongside `reviewVerdict`; omitted for every other phase.
	 */
	reviewOrdinal?: number;
	/**
	 * This Review run's automation outcome (issue #235), e.g.
	 * `manual-intervention-required` when it submitted the last
	 * `request-changes` verdict the cap allows. Set only alongside
	 * `reviewVerdict`; omitted for every other phase.
	 */
	reviewAutomationOutcome?: ReviewAutomationOutcome;
	/**
	 * This Review run's fold-in declaration (issue #953) — the split siblings whose
	 * whole scope the reviewer traced through the reviewed diff. Set only alongside
	 * `reviewVerdict`, and only by the reviews that declared one; omitted (left
	 * as-is) for every other phase and every ordinary review.
	 */
	reviewAbsorbed?: ReviewAbsorbed[];
	/**
	 * The successful outcome a completed Resolve problem run's report named (issue
	 * #1462). Set only by a Resolve problem run that settled `completed`; omitted
	 * (left as-is) for every other phase and settle.
	 */
	resolveProblemOutcome?: ResolveProblemOutcome;
	/**
	 * What a completed Respond-to-CI `no-fix` run found (issue #1488). Set only by
	 * that settle; omitted (left as-is) for every other phase and settle.
	 */
	ciDiagnosis?: CiDiagnosis;
	/**
	 * The PR this run *produced*, as reported in its phase result — the PR half of
	 * the worker→PR attribution record (ADR-004 §4, issue #398). Set only by a
	 * PR-producing phase (Implementation); omitted (left as-is) for every other
	 * phase, so a non-implementation finalize never touches the column.
	 */
	producedPrUrl?: string;
	/**
	 * This run's recorded cancellation origin (issue #308) — set only on a
	 * `failed` run whose cancellation was requested through the supported
	 * dashboard/API `terminate` action. Pass explicit `null` for a cancelled run
	 * whose marker carried no origin (marker-only/external); omit entirely for
	 * every non-cancellation finalize, which leaves the column untouched.
	 */
	cancellation?: CancellationOrigin | null;
	/** Structured Planning scope persisted only after a successful normal Planning run. */
	planningScope?: ProposedScope;
	/** Evidence-based explanation for a terminal failure; raw `error` remains untouched. */
	failureDiagnosis?: FailureDiagnosis;
	/**
	 * The Tier 2 checkpoint a `checkpointed` settle hands its continuation
	 * (issue #503). Set only alongside `status: 'checkpointed'`; omitted for every
	 * other settle, which leaves the column as-is.
	 */
	checkpoint?: Checkpoint;
	/**
	 * The run's checkpoint-continuation count *after* this settle — written only by a
	 * `checkpointed` settle, which is the one thing that spends the budget. A usage-limit
	 * stop's `checkpointed` settle writes it unchanged (issue #1219).
	 */
	continuationCount?: number;
	/**
	 * The run's progress-bearing continuation count and no-progress streak *after* this
	 * settle (issue #1256) — written only by a `checkpointed` settle, alongside
	 * {@link continuationCount}, and unchanged by a usage-limit stop's.
	 */
	continuationProgressCount?: number;
	continuationNoProgressStreak?: number;
	/**
	 * Atomic guard: apply this settle **only** while the row still holds this
	 * status, exactly as {@link resetRunToRunning}'s `fromStatus` guards a retry.
	 * Omitted (the usual case) the settle is unconditional.
	 *
	 * It exists for a settle that races another party's, where the other party's
	 * verdict must win: the pre-run deferral (`deferBeforeRun`, `consumer.ts`)
	 * hands its dispatch back to `pending` *before* writing `deferred` on the run
	 * it just created, and board-phase retirement (issue #909) can cancel that
	 * now-`pending` dispatch and settle its run in between. Guarding on `running`
	 * — the status `createRun`/`resetRunToRunning` left the row in moments earlier
	 * — makes the late `deferred` write a no-op instead of resurrecting a run the
	 * card already retired, which the startup backfill
	 * (`listDeferredRunsWithoutActiveDispatch`) would then re-dispatch.
	 */
	fromStatus?: RunStatus;
}

/**
 * Finalize a run: set its terminal `status`, `completedAt`, and whichever of the
 * outcome columns the caller passed. Omitted fields are simply left as-is:
 * `exitCode` stays null for a run that never produced a result, and an omitted
 * `engine` preserves the effective CLI recorded at creation/reset (issue #169)
 * rather than blanking it — e.g. a deferral before the agent ran keeps showing
 * the run's engine while it is retry-pending.
 *
 * Returns whether a row was written — always `true` for an unguarded settle,
 * `false` when {@link CompleteRunInput.fromStatus} was supplied and the row has
 * since moved off that status (someone else settled it first).
 */
export async function completeRun(runId: string, input: CompleteRunInput): Promise<boolean> {
	return await getDb().transaction(async (tx) => {
		const settled = await completeRunIn(tx, runId, input);
		if (settled) await closeSettledRunAttempts(tx, [runId]);
		return settled;
	});
}

async function completeRunIn(
	tx: Pick<ReturnType<typeof getDb>, 'update'>,
	runId: string,
	input: CompleteRunInput,
): Promise<boolean> {
	const rows = await tx
		.update(runs)
		.set({
			status: input.status,
			engine: input.engine,
			exitCode: input.exitCode,
			timedOut: input.timedOut,
			error: input.error,
			durationMs: input.durationMs,
			nextRetryAt: input.nextRetryAt,
			usage: input.usage,
			agentSessionId: input.agentSessionId,
			reviewVerdict: input.reviewVerdict,
			reviewOrdinal: input.reviewOrdinal,
			reviewAutomationOutcome: input.reviewAutomationOutcome,
			reviewAbsorbed: input.reviewAbsorbed,
			resolveProblemOutcome: input.resolveProblemOutcome,
			ciDiagnosis: input.ciDiagnosis,
			producedPrUrl: input.producedPrUrl,
			// Spread rather than assigned so an omitted `recovery` still leaves the
			// column untouched, while a supplied one goes through the sticky-key merge
			// (issue #567) instead of clobbering the run's recorded machine location.
			...(input.recovery !== undefined ? { recovery: recoveryWriteSql(input.recovery) } : {}),
			cancellation: input.cancellation,
			planningScope: input.planningScope,
			failureDiagnosis: input.failureDiagnosis,
			checkpoint: input.checkpoint,
			continuationCount: input.continuationCount,
			continuationProgressCount: input.continuationProgressCount,
			continuationNoProgressStreak: input.continuationNoProgressStreak,
			completedAt: new Date(),
		})
		.where(
			input.fromStatus
				? and(eq(runs.id, runId), eq(runs.status, input.fromStatus))
				: eq(runs.id, runId),
		)
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * Reset an existing run row back to `running` for a retry (issue #136), so a
 * re-run reuses its original row rather than inserting a second one — the
 * dashboard then shows one run whose status flips, not two. Clears the terminal
 * columns a prior settle wrote (`completedAt`/`error`/`nextRetryAt`) and the
 * outcome columns (`engine`/`exitCode`/`timedOut`/`durationMs`/`usage`) so the
 * fresh attempt records its own; `model`/`reasoning` can be updated if a new one
 * is selected (pass `reasoning: null` to clear a now-incompatible level after a
 * CLI/model change; both left as-is when the arg is `undefined`). `engine` is the
 * effective CLI to record for this attempt (issue #169): a passed value is stored
 * so the row shows its engine while `running`, and an omitted one clears the
 * column (the worker repopulates it on pickup, or finalization records what ran).
 * Returns `true` when a row was updated, `false` when no row matched (it was
 * pruned, or no longer has `fromStatus` when that atomic guard is supplied) — the
 * caller then falls back to `createRun`. Best-effort like the rest of run
 * tracking: the worker swallows/logs any throw.
 *
 * `startedAt` is bumped to now so the row's age reflects *this* attempt, not the
 * original one: the dashboard's live duration measures the current run, and the
 * stale-row reconciliation ({@link failStaleRunningRuns}) — which fails a
 * `running` row once it outlives any plausible timeout — measures each attempt
 * from its own start rather than wrongly reaping a just-retried row for the
 * elapsed time of a hours-old first attempt (issue #165).
 */
export async function resetRunToRunning(
	runId: string,
	jobPayload?: SwarmJob,
	fromStatus?: RunStatus,
	model?: string,
	timeoutMs?: number,
	reasoning?: string | null,
	engine?: AgentCli,
	agentSessionId?: string | null,
	recovery?: typeof runs.$inferSelect.recovery | null,
	workerId?: string,
	workerFencingToken?: number,
	workerUserId?: string,
): Promise<boolean> {
	// The previous attempt's outcome lives only in the columns overwritten below, so
	// any attempt a settle writer did not close is closed from them first.
	return await getDb().transaction(async (tx) => {
		await closeSettledRunAttempts(tx, [runId]);
		return await resetRunRowToRunning(
			tx,
			runId,
			jobPayload,
			fromStatus,
			model,
			timeoutMs,
			reasoning,
			engine,
			agentSessionId,
			recovery,
			workerId,
			workerFencingToken,
			workerUserId,
		);
	});
}

async function resetRunRowToRunning(
	tx: Pick<ReturnType<typeof getDb>, 'update'>,
	runId: string,
	jobPayload: SwarmJob | undefined,
	fromStatus: RunStatus | undefined,
	model: string | undefined,
	timeoutMs: number | undefined,
	reasoning: string | null | undefined,
	engine: AgentCli | undefined,
	agentSessionId: string | null | undefined,
	recovery: typeof runs.$inferSelect.recovery | null | undefined,
	workerId: string | undefined,
	workerFencingToken: number | undefined,
	workerUserId: string | undefined,
): Promise<boolean> {
	const rows = await tx
		.update(runs)
		.set({
			status: 'running',
			workerId: workerId ?? null,
			workerUserId: workerUserId ?? null,
			workerFencingToken: workerFencingToken ?? null,
			startedAt: new Date(),
			completedAt: null,
			error: null,
			nextRetryAt: null,
			engine: engine ?? null,
			exitCode: null,
			timedOut: false,
			durationMs: null,
			usage: null,
			// Clear any prior verdict so a re-running Review row shows lifecycle
			// status, not a stale verdict, until it submits a fresh one (issue #218).
			reviewVerdict: null,
			// Same for the safety-cap slot/automation outcome (issue #235) — a retry
			// re-marks them once it re-submits.
			reviewOrdinal: null,
			reviewAutomationOutcome: null,
			// Same for the fold-in declaration (issue #953): the fresh pass restates
			// it or it is not claimed, so a retry must never leave a stale one behind
			// for a later merge to act on.
			reviewAbsorbed: null,
			// Same for a Resolve problem attempt's outcome (issue #1462): a retry
			// re-records it once it settles `completed` again.
			resolveProblemOutcome: null,
			// Same for a Respond-to-CI attempt's diagnosis (issue #1488).
			ciDiagnosis: null,
			// Same for merge-automation state (issue #278): a re-run Review that
			// approves again starts a fresh outcome generation rather than showing
			// a previous attempt's stale merge status while it re-submits.
			reviewMergeOutcome: null,
			reviewMergeMessage: null,
			reviewMergeAttempt: null,
			reviewMergeApprovedHeadSha: null,
			// The updated-head re-run belongs to that generation too (issue #1433).
			reviewMergeChecksRerunHeadSha: null,
			reviewMergeChecksRerunAt: null,
			// Same for the superseded-approval stamp (issue #1079): a re-running review
			// has not been superseded, and its fresh approval is the one the next merge
			// dispatch judges.
			reviewSupersededAt: null,
			// `producedPrUrl` is deliberately *not* cleared (issue #398): the PR is a
			// real external artifact that outlives the attempt, so a resumed
			// Implementation retry re-reports the same URL and overwrites it, whereas
			// clearing would erase the record of a PR that exists.
			// `repository` is deliberately left alone too (issue #683): a retry re-runs
			// the same work against the same repository, so the row keeps the one it
			// was created for.
			// `continuationCount` and `checkpoint` are deliberately *not* cleared either
			// (issue #503): the count is the bound on the Tier 2 fallback, so resetting
			// it on the very retry the fallback scheduled would make the loop unbounded,
			// and the checkpoint is what this attempt is being seeded from — and the
			// baseline its next stop's progress is judged against (issue #1256), which is
			// why `continuationProgressCount` and `continuationNoProgressStreak` stay too.
			// "Reset & restart" ({@link clearRunRecovery}) is what discards them all.
			// A retried attempt hasn't (yet) been cancelled — clear a prior attempt's
			// recorded origin so a genuine failure this time never shows a stale
			// "cancelled via dashboard" origin left over from before the retry.
			cancellation: null,
			// A retry must not carry forward an explanation from its prior terminal
			// attempt. Planning scope remains as its last successful artifact until a
			// new successful Planning attempt replaces it.
			failureDiagnosis: null,
			...(jobPayload !== undefined ? { jobPayload } : {}),
			...(model !== undefined ? { model } : {}),
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(reasoning !== undefined ? { reasoning } : {}),
			...(agentSessionId !== undefined ? { agentSessionId } : {}),
			// The re-bind this issue's defect hid behind (#567): `worker_id` above is
			// being overwritten with *this* attempt's worker, so the machine holding the
			// preserved checkout would be lost here if the recovery record were replaced
			// wholesale. `recoveryWriteSql` carries it onto the new record.
			...(recovery !== undefined ? { recovery: recoveryWriteSql(recovery) } : {}),
		})
		.where(fromStatus ? and(eq(runs.id, runId), eq(runs.status, fromStatus)) : eq(runs.id, runId))
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * Stamp that a Reset & restart of the run is beginning its destructive steps
 * (issue #1210) — the mark the reconciler's periodic orphan backfill keys its
 * settle grace on, so it never imports the run inside the Reset's window.
 */
export async function markRunResetStarted(runId: string): Promise<void> {
	await getDb().update(runs).set({ resetStartedAt: new Date() }).where(eq(runs.id, runId));
}

/** Persist a newer retry checkpoint without changing the run's lifecycle state. */
export async function updateRunJobPayload(runId: string, jobPayload: SwarmJob): Promise<void> {
	await getDb().update(runs).set({ jobPayload }).where(eq(runs.id, runId));
}

/**
 * Atomically finalize a run as user-terminated (issue #166): flip it to `failed`
 * with the explicit user-termination `reason`, stamp `completedAt`, and clear the
 * retry-shaped columns (`nextRetryAt`, `agentSessionId`) so it can't be picked up
 * or resumed. Preserves the run's other columns (logs live in `run_logs`, which
 * this never touches) so the terminated run keeps whatever it produced.
 *
 * The optional `fromStatus` makes the write a conditional claim: pass `'deferred'`
 * and the update only lands while the row is still deferred — losing the race to
 * a concurrent worker pickup (which flipped it to `running`) returns `false`
 * rather than clobbering an in-flight run, so the caller can fall back to the
 * notify-the-worker path. Returns whether a row was updated.
 */
export async function markRunUserTerminated(
	runId: string,
	reason: string,
	fromStatus?: RunStatus,
): Promise<boolean> {
	return failRunFromStatus(
		runId,
		reason,
		fromStatus,
		diagnoseFailure({ knownCondition: 'user-terminated' }),
	);
}

/**
 * Atomically fail a run with `reason`, clearing the retry-shaped columns
 * (`nextRetryAt`, `agentSessionId`) so it can't be picked up or resumed. The
 * generic primitive behind {@link markRunUserTerminated} and the dispatch
 * reconciler's dead-lease repair (issue #284). `fromStatus` makes the write a
 * conditional claim; returns whether a row was updated.
 */
export async function failRunFromStatus(
	runId: string,
	reason: string,
	fromStatus?: RunStatus,
	failureDiagnosis?: FailureDiagnosis,
): Promise<boolean> {
	return await getDb().transaction(async (tx) => {
		const rows = await tx
			.update(runs)
			.set({
				status: 'failed',
				error: reason,
				nextRetryAt: null,
				agentSessionId: null,
				failureDiagnosis,
				completedAt: new Date(),
			})
			.where(fromStatus ? and(eq(runs.id, runId), eq(runs.status, fromStatus)) : eq(runs.id, runId))
			.returning({ id: runs.id });
		await closeSettledRunAttempts(
			tx,
			rows.map((row) => row.id),
		);
		return rows.length > 0;
	});
}

/**
 * Atomic transaction to cancel a deferred run and its active dispatch consistently,
 * preserving session info and payload for future recovery retry. `cancellation`
 * (issue #308) is persisted on the row alongside the neutral `reason` — the
 * `terminate` mutation's already-recorded origin, so the row and the durable
 * Redis origin agree without a second read.
 *
 * A `checkpointed` run (issue #503) is claimed by the same path: it is the other
 * retry-pending state, so a user terminating it must settle its waiting dispatch
 * exactly as for a `deferred` one. It reports no `preservedSession` (it has none),
 * which is what makes the caller's checkout reconciliation treat its worktree as
 * ordinary protected work rather than a resumable session's.
 */
export async function cancelDeferredRunInDb(
	runId: string,
	reason: string,
	cancellation: CancellationOrigin,
): Promise<{
	success: boolean;
	dispatch: { id: string; wakeSeq: number } | null;
	/**
	 * The session id this cancellation preserved as resumable recovery, or `null`
	 * when the deferred run had none. The terminate mutation uses it to reconcile
	 * the checkout: a preserved session keeps it, no session lets a clean checkout
	 * be removed.
	 */
	preservedSession: string | null;
}> {
	const db = getDb();
	return await db.transaction(async (tx) => {
		const runRows = await tx
			.select({
				status: runs.status,
				agentSessionId: runs.agentSessionId,
				jobPayload: runs.jobPayload,
			})
			.from(runs)
			.where(eq(runs.id, runId))
			.limit(1);
		const run = runRows[0];
		if (!run || !isRetryPendingStatus(run.status)) {
			return { success: false, dispatch: null, preservedSession: null };
		}

		const dispatchRows = await tx
			.select({ id: dispatches.id, state: dispatches.state, wakeSeq: dispatches.wakeSeq })
			.from(dispatches)
			.where(
				and(
					eq(dispatches.runId, runId),
					inArray(dispatches.state, ['pending', 'leased', 'running', 'retry-scheduled']),
				),
			)
			.limit(1);
		const dispatch = dispatchRows[0];

		if (dispatch) {
			await tx
				.update(dispatches)
				.set({
					state: 'cancelled',
					lastError: reason,
					waitReason: null,
					leaseOwner: null,
					leaseExpiresAt: null,
					completedAt: new Date(),
					updatedAt: new Date(),
				})
				.where(eq(dispatches.id, dispatch.id));
		}

		const hasSession = run.agentSessionId !== null;
		const recoveryVal = hasSession
			? {
					state: 'preserved' as const,
					agentSessionId: run.agentSessionId,
				}
			: null;

		await tx
			.update(runs)
			.set({
				status: 'failed',
				error: reason,
				nextRetryAt: null,
				agentSessionId: run.agentSessionId,
				// Through the sticky-key merge like every other recovery write (issue
				// #567): terminating a deferred run keeps its session *and*, when the
				// checkout is on another host, keeps the checkout — so the operator's next
				// "Resume" is still a continuation and must still be pinned. Replacing the
				// record wholesale here would drop the machine and send that resume to
				// whichever worker was free, which is the defect this pin exists to close.
				recovery: recoveryWriteSql(recoveryVal),
				cancellation,
				failureDiagnosis: diagnoseFailure({ knownCondition: 'user-terminated' }),
				completedAt: new Date(),
			})
			.where(eq(runs.id, runId));

		return {
			success: true,
			dispatch: dispatch ? { id: dispatch.id, wakeSeq: dispatch.wakeSeq } : null,
			preservedSession: hasSession ? run.agentSessionId : null,
		};
	});
}

/**
 * Record that terminating a run left protected work behind that could not be
 * safely removed (`src/worktree/termination-cleanup.ts`). A narrow update of the
 * recovery record only: it never reopens or reschedules the already-cancelled
 * dispatch, so a blocked cleanup on the deferred-termination path stays a
 * terminal, non-resumable outcome. Idempotent and best-effort — a caller swallows
 * a throw the same way the rest of run tracking does.
 */
export async function recordRunCleanupBlocked(
	runId: string,
	blockedReason: 'dirty' | 'unpushed' | 'live-leased',
): Promise<void> {
	await getDb()
		.update(runs)
		// Merged rather than replaced (issue #567): a checkout that could not be removed
		// is *still on* the machine that holds it, so this is the last write that should
		// forget where that is — and an `abandonedWorkerId` is a historical fact no
		// later write may erase.
		.set({ recovery: recoveryWriteSql({ state: 'blocked', blockedReason }) })
		.where(eq(runs.id, runId));
}

/**
 * Record the machine that holds this run's **preserved checkout** (issue #567),
 * taken from the attempt's own `worker_id` — the one moment at which the two are
 * still the same fact, since `worker_id` is overwritten by every later bind.
 *
 * Called at each settle that leaves a checkout behind for a continuation to adopt:
 * a resumable/`checkpointed`/delivery-resume deferral, and a cancellation that
 * preserved its session. Merged into whatever recovery record that settle wrote
 * rather than replacing it, so it composes with `preserved`/`blocked` alike.
 *
 * A run with no recorded worker (an unfederated one) matches nothing and records
 * nothing: there is no other machine it could have been dispatched to, so there is
 * nothing to pin. Best-effort like the rest of run tracking — the caller swallows
 * and logs a throw.
 */
export async function recordRunPreservedWorker(runId: string): Promise<void> {
	await getDb()
		.update(runs)
		.set({
			recovery: sql`coalesce(${runs.recovery}, '{}'::jsonb) || jsonb_build_object('preservedWorkerId', ${runs.workerId})`,
		})
		.where(and(eq(runs.id, runId), isNotNull(runs.workerId)));
}

/**
 * Record the machine that holds this run's **provisioned Implementation branch**
 * (issue #1197), so a "Retry now" that reuses the branch is pinned to it.
 *
 * Called after a failed settle, whose `recovery: null` write drops any pin. The
 * branch premise is read off the *stored* payload because that is the only place the
 * provisioning checkpoint lives: the dispatcher's `persistBranchProvisioned` writes the
 * run row, not the in-memory job, and the row's payload is what "Retry now" rebuilds
 * from. If that fire-and-forget write has not landed when the failure settles, nothing
 * is recorded and the retry restarts the phase (`dropCheckoutContinuation`), which is
 * safe.
 *
 * Unlike #954's rule that `worker_id` is never a substitute pin, `worker_id` is the
 * right machine here. An attempt that *carried* the branch premise ran pinned to the
 * machine holding the branch: it is a continuation, and its re-bind keeps the pin. An
 * attempt that did not carry it has the premise on the row only because it provisioned
 * the branch itself.
 *
 * A run with no recorded worker (an unfederated one) matches nothing and records
 * nothing, exactly as {@link recordRunPreservedWorker}. Best-effort on the same terms.
 */
export async function recordRunBranchHolder(runId: string): Promise<void> {
	await getDb()
		.update(runs)
		.set({
			recovery: sql`coalesce(${runs.recovery}, '{}'::jsonb) || jsonb_build_object('preservedWorkerId', ${runs.workerId})`,
		})
		.where(
			and(
				eq(runs.id, runId),
				isNotNull(runs.workerId),
				sql`${runs.jobPayload} ->> 'implementationBranchProvisioned' = 'true'`,
			),
		);
}

/**
 * Record that **this attempt's machine** could not obtain the commit the phase's
 * checkout has to be detached at (issue #1018), taken from the attempt's own
 * `worker_id` exactly as {@link recordRunPreservedWorker} is.
 *
 * Appended rather than replaced: each failing machine adds itself, so the next
 * attempt can prefer one that has not failed yet, and the list is what eventually
 * bounds the search once every eligible machine is on it. The `@>` guard makes a
 * repeat observation a no-op instead of growing the array — and, together with the
 * sticky merge in {@link recoveryWriteSql}, is what lets this be written *before*
 * the settle that immediately rewrites the column.
 *
 * A run with no recorded worker (an unfederated one) matches nothing and records
 * nothing: there is no other machine to steer a retry towards. Best-effort like the
 * rest of run tracking — the caller swallows and logs a throw.
 */
export async function recordRunCommitUnavailableWorker(runId: string): Promise<void> {
	await appendRunRecoveryWorker(runId, 'commitUnavailableWorkerIds');
}

/**
 * Record that **this attempt's machine** lost its transport session under this run
 * and did not return within the grace (issue #1075), so its automatic retry prefers
 * another machine. Taken from the attempt's own `worker_id`, appended and
 * de-duplicated exactly as {@link recordRunCommitUnavailableWorker} is, and
 * best-effort on the same terms.
 */
export async function recordRunTransportLostWorker(runId: string): Promise<void> {
	await appendRunRecoveryWorker(runId, 'transportLostWorkerIds');
}

/**
 * Record that this run is being settled with the late result `workerId` reported
 * after its transport was lost (issue #1076), so the run detail can say so. Sticky
 * across the settle's own recovery writes ({@link recoveryWriteSql}). Best-effort on
 * the same terms as the lists below: the caller swallows and logs a throw, since a
 * missing marker costs the run nothing but the line that explains it.
 */
export async function recordRunLateResultAccepted(runId: string, workerId: string): Promise<void> {
	await getDb()
		.update(runs)
		.set({
			recovery: sql`coalesce(${runs.recovery}, '{}'::jsonb) || jsonb_build_object(
				'lateResultAcceptedFromWorkerId', ${workerId}::text
			)`,
		})
		.where(eq(runs.id, runId));
}

/** The two sticky worker lists on `runs.recovery` the dispatch gate passes over. */
type PassedOverWorkerListKey = 'commitUnavailableWorkerIds' | 'transportLostWorkerIds';

/** Append the attempt's own `worker_id` to one of the run's passed-over lists, once. */
async function appendRunRecoveryWorker(runId: string, key: PassedOverWorkerListKey): Promise<void> {
	await getDb()
		.update(runs)
		.set({
			recovery: sql`coalesce(${runs.recovery}, '{}'::jsonb) || jsonb_build_object(
				${key}::text,
				coalesce(${runs.recovery} -> ${key}::text, '[]'::jsonb)
					|| to_jsonb(${runs.workerId}::text)
			)`,
		})
		.where(
			and(
				eq(runs.id, runId),
				isNotNull(runs.workerId),
				sql`not coalesce(${runs.recovery} -> ${key}::text, '[]'::jsonb)
					@> to_jsonb(${runs.workerId}::text)`,
			),
		);
}

/**
 * The machines this run's next attempt should start somewhere other than — the
 * dispatch gate's read of what {@link recordRunCommitUnavailableWorker} (issue
 * #1018) and {@link recordRunTransportLostWorker} (issue #1075) wrote, as one
 * de-duplicated list.
 *
 * Answers an empty array for a run that has none, for a run that does not exist,
 * and for a malformed record: the list only ever *reorders* a preference the gate
 * would otherwise make blindly, so a value it cannot read must degrade to today's
 * behaviour rather than narrow the roster on a guess.
 */
export async function listRunPassedOverWorkerIds(runId: string): Promise<string[]> {
	const rows = await getDb()
		.select({ recovery: runs.recovery })
		.from(runs)
		.where(eq(runs.id, runId))
		.limit(1);
	const recovery = rows[0]?.recovery;
	const ids = new Set<string>();
	for (const recorded of [recovery?.commitUnavailableWorkerIds, recovery?.transportLostWorkerIds]) {
		if (!Array.isArray(recorded)) continue;
		for (const id of recorded) {
			if (typeof id === 'string' && id.length > 0) ids.add(id);
		}
	}
	return [...ids];
}

/**
 * Clear a run's recovery record for a "Reset & restart" (issue #424): the fresh
 * attempt starts from a clean slate, so a `blocked`/`preserved` record must not
 * keep misleading retention (`hasResumableDeferredRun`), the reclaim gate, or
 * the UI. The captured session id goes with it — a retained session must never
 * outlive the checkout it would have resumed.
 *
 * The Tier 2 record goes too (issue #503): the reset discards the checkout, so the
 * `checkpoint` describes a working tree that no longer exists, and the whole point
 * of the action is to start over — which means the spent `continuationCount` is
 * forgiven, with its progress count and no-progress streak (issue #1256). This is the
 * *only* path that resets those counts; an ordinary retry keeps them, or the fallback
 * would never be bounded.
 *
 * One thing is not cleared but *converted* (issue #567): a recorded
 * `preservedWorkerId` becomes an `abandonedWorkerId`. Clearing the pin is what frees
 * the run to restart on any machine — the point of the action — but a run that
 * started over instead of continuing used to leave no trace at all, so the machine
 * whose work was given up is kept as the record of it. An existing
 * `abandonedWorkerId` is retained when there is no pin to replace it, and a run with
 * neither ends up with a `NULL` column exactly as before.
 *
 * The commit-unavailability list (issue #1018) and the transport-lost list (issue
 * #1075) are cleared with everything else, and that is the action's whole job here:
 * it is the one operator gesture that forgives a machine SWARM has been steering this
 * run away from.
 */
export async function clearRunRecovery(runId: string): Promise<void> {
	await getDb()
		.update(runs)
		.set({
			recovery: sql`nullif(
				jsonb_strip_nulls(
					jsonb_build_object(
						'abandonedWorkerId',
						coalesce(${runs.recovery} -> 'preservedWorkerId', ${runs.recovery} -> 'abandonedWorkerId')
					)
				),
				'{}'::jsonb
			)`,
			agentSessionId: null,
			checkpoint: null,
			continuationCount: 0,
			continuationProgressCount: 0,
			continuationNoProgressStreak: 0,
		})
		.where(eq(runs.id, runId));
}

/**
 * Whether a *different* run is still live (`running`) for this project task —
 * the "is this worktree lease genuinely owned, or stale?" question asked before
 * reclaiming a `live-leased` checkout. Two callers share it so the two paths
 * cannot drift apart: the reset action (issue #424,
 * `src/dispatch/run-reset.ts`), and the run-side half of the provision-time
 * collision gate's liveness signal (issue #427,
 * `src/worktree/lease-liveness.ts`, which additionally weighs executing
 * dispatches).
 *
 * `excludeRunId` is the asking run, and omitting it means "any live run counts".
 * The reset path excludes the run being reset — its own lease is precisely the
 * stale marker to clear — and the collision gate excludes the provisioning
 * attempt, whose row is already `running` by then, so an un-excluded query would
 * always see itself. A zombie `running` row (a worker killed without settling it)
 * deliberately still counts as live; `failOrphanedRunningRuns` /
 * `failStaleRunningRuns` reap those, after which the next attempt recovers.
 *
 * Keyed on `(project, task)` on purpose: it answers for the `(project, task)`-keyed
 * worktree lease (`buildLeaseKey`, `src/worktree/worktree-lease.ts`), so a
 * same-numbered task in another repository can only make the answer "live" — the
 * fail-closed direction. Scoping it without re-keying the lease would let a reset
 * clear a lease another repository's live run holds (issue #1108).
 */
export async function hasLiveRunForTask(
	projectId: string,
	taskId: string,
	excludeRunId?: string,
): Promise<boolean> {
	const conditions = [
		// Pipeline work only (issue #971): this is "does a live phase still own the
		// checkout?", and a maintenance run holds no lease to own one with.
		eq(runs.kind, PIPELINE_RUN_KIND),
		eq(runs.projectId, projectId),
		eq(runs.taskId, taskId),
		eq(runs.status, 'running'),
	];
	if (excludeRunId) conditions.push(ne(runs.id, excludeRunId));
	const rows = await getDb()
		.select({ id: runs.id })
		.from(runs)
		.where(and(...conditions))
		.limit(1);
	return rows.length > 0;
}

/**
 * How many runs this project has in flight, using the same liveness notion as
 * {@link hasLiveRunForTask}: a `running` row, zombies included, since
 * `failOrphanedRunningRuns` / `failStaleRunningRuns` are what reap those.
 *
 * The project-scoped twin of the worker-side `deriveWorkerRunState().busy`, and read
 * for the same reason — `projects.delete` refuses while the answer is non-zero
 * (issue #854), because deleting the project cascades those very `runs` and
 * `dispatches` rows out from under a worker still executing them. It is a count
 * rather than a boolean so the refusal can say how many.
 *
 * Takes an executor so the delete guard can read it inside the same transaction
 * that locked the project and its dispatches (`deleteIdleProjectFromDb`): a row
 * this count is compared against must not be able to appear between the read and
 * the `DELETE`.
 */
export async function countRunningRunsForProject(
	projectId: string,
	db: Pick<ReturnType<typeof getDb>, 'select'> = getDb(),
): Promise<number> {
	const rows = await db
		.select({ total: count() })
		.from(runs)
		.where(
			and(
				// Pipeline work only (issue #971): a machine mid-update is not executing
				// this project's work, so it must not block deleting the project. This is
				// also the only place anything counts running runs *per project* — project
				// concurrency proper is computed from `dispatches` claims, which a
				// maintenance run never creates.
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.status, 'running'),
			),
		);
	return rows[0].total;
}

/**
 * The `running` board-driven runs (Planning, Implementation) of one project task
 * **in one repository** — what a card moved to Backlog terminates (issue #1451).
 *
 * Phase-filtered on {@link BOARD_DRIVEN_PHASES} because that is the whole rule
 * keeping Review and the other SCM-driven phases (Respond-to-review,
 * Respond-to-CI, Resolve-conflicts) out of reach of a board move: they share the
 * task id but are keyed on the pull request, not on the card's column.
 * Repository-scoped, exactly as {@link getLatestRunForTask}, because the answer
 * is *terminated*: a same-numbered task in another of the project's repositories
 * is a different card's work (issue #1108). Pipeline runs only, like every other
 * task-keyed read here.
 */
export async function listRunningBoardDrivenRunsForTask(
	projectId: string,
	repository: string,
	taskId: string,
): Promise<{ id: string; phase: string }[]> {
	return getDb()
		.select({ id: runs.id, phase: runs.phase })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.taskId, taskId),
				eq(runs.status, 'running'),
				inArray(runs.phase, [...BOARD_DRIVEN_PHASES]),
			),
		);
}

/**
 * Resolve the most recent run for one project task and phase **in one
 * repository**. Fresh webhook reruns use this to find a deferred or failed row
 * that can be reused.
 *
 * Repository-scoped because issue numbers are per repository: `(project, task)`
 * names a task only while a project holds one repository, and a reused row keeps
 * its `repository`, title, URL, checkpoint and continuation count through
 * `resetRunToRunning` — so a cross-repository hit hands one task another's
 * identity (issue #1108). The match is exact, as
 * {@link getReviewAbsorbedForPullRequest}'s is, because `createRun` writes the
 * same scoped `project.repo` callers pass here.
 */
export async function getLatestRunForTask(
	projectId: string,
	repository: string,
	taskId: string,
	phase: TriggerPhase,
): Promise<RunRow | undefined> {
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.taskId, taskId),
				eq(runs.phase, phase),
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0];
}

/**
 * The board card SWARM last recorded for this project task — the provider-native
 * work-item id of the most recent run that carried one.
 *
 * The durable card↔task link the PR-driven phases resolve their board card
 * through (issue #498): every board-driven run persists `runs.work_item_id`
 * alongside its `(project_id, task_id)`, so a later phase that knows only the
 * task can recover the card without guessing a provider-shaped URL for it
 * (ai/ARCHITECTURE.md "Task identity"). Rows carrying no card — the PR-driven
 * phases' own rows, which sit alongside the board-driven ones for the same task
 * and are usually *newer* — are skipped rather than read as "no card"; so is the
 * empty-string id a provider with an unresolvable item would have written.
 *
 * `undefined` when nothing links the task to a card: the board never drove it, or
 * the run rows have since been pruned. The caller falls back or skips its report;
 * this is a soft miss, not bad input.
 */
export async function findBoardItemIdForTask(
	projectId: string,
	taskId: string,
): Promise<string | undefined> {
	const rows = await getDb()
		.select({ workItemId: runs.workItemId })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.taskId, taskId),
				isNotNull(runs.workItemId),
				ne(runs.workItemId, ''),
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.workItemId ?? undefined;
}

/**
 * The worker whose Implementation run produced pull request `prNumber` of
 * `repository` (issue #1249) — the operator a write made on that pull request
 * author's behalf (merge, branch update, check re-run) runs as.
 *
 * Read off the attribution record (`runs.worker_id` + `produced_pr_url`, ADR-004 §4).
 * The URL is matched on its trailing `/<number>`, which every provider's pull-request
 * URL ends in, rather than rebuilt from a URL grammar: a provider may report its own
 * web URL in a casing or encoding that grammar does not reproduce. The newest such run
 * naming a worker wins — a retried Implementation that recovered the open pull request
 * on another machine pushed to it as that machine's operator.
 *
 * `undefined` when no run recorded producing it with a worker still registered —
 * a pull request a person opened, or one whose producing worker was removed
 * (`worker_id` is `ON DELETE SET NULL`).
 */
export async function findPullRequestProducerWorkerId(
	projectId: string,
	repository: string,
	prNumber: string,
): Promise<string | undefined> {
	if (!/^\d+$/.test(prNumber)) return undefined;
	const rows = await getDb()
		.select({ workerId: runs.workerId })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.phase, 'implementation'),
				isNotNull(runs.workerId),
				sql`${runs.producedPrUrl} LIKE ${`%/${prNumber}`}`,
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.workerId ?? undefined;
}

/**
 * The task branch Implementation last decided for this project task (issue #1241) —
 * the `taskBranch` its newest run carrying one stored on its job payload.
 *
 * The branch name is decided once per task and kept: a later attempt or a fresh
 * dispatch of the same card reuses it instead of rendering the repository's pattern
 * again, which could choose a different `{friendly_name}` than the one a pull request
 * is already open from. Repository-scoped like the run itself, since a same-numbered
 * task in another repository of the project is different work (issue #1108).
 *
 * `undefined` when no run stored one — the task never reached a decided branch, or
 * every run predates issue #1241 — and the phase then decides as a first attempt does.
 */
export async function findStoredTaskBranch(
	projectId: string,
	repository: string,
	taskId: string,
): Promise<string | undefined> {
	return findStoredImplementationValue(projectId, repository, taskId, 'taskBranch');
}

/**
 * The task whose Implementation stored `branch` as its task branch (issue #1247) — the
 * reverse of {@link findStoredTaskBranch}, so a pull request keeps resolving to the task
 * SWARM opened it for whatever happens to the repository's branch naming afterwards.
 * Repository-scoped like the forward read (issue #1108). Newest run first.
 *
 * `undefined` when no Implementation run of this repository stored that name — a branch
 * SWARM never decided, or one whose every run predates issue #1241.
 */
export async function findTaskIdForStoredTaskBranch(
	projectId: string,
	repository: string,
	branch: string,
): Promise<string | undefined> {
	// The key is a literal for the same reason as in `findStoredImplementationValue`;
	// the branch itself stays a bound parameter.
	const field = sql.raw(`'taskBranch'`);
	const rows = await getDb()
		.select({ taskId: runs.taskId })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.phase, 'implementation'),
				isNotNull(runs.taskId),
				sql`${runs.jobPayload} ->> ${field} = ${branch}`,
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.taskId ?? undefined;
}

/**
 * The commit subject Implementation last decided for this project task (issue #1242) —
 * the `commitSubject` its newest run carrying one stored on its job payload. Decided
 * once and kept exactly like {@link findStoredTaskBranch}'s branch: a later attempt
 * commits with it again, and the control plane hands it to the task's Respond-to-review
 * and Respond-to-CI dispatches so their fix commits carry it too.
 *
 * `undefined` when no run stored one — the task never reached delivery, or every run
 * predates issue #1242.
 */
export async function findStoredCommitSubject(
	projectId: string,
	repository: string,
	taskId: string,
): Promise<string | undefined> {
	return findStoredImplementationValue(projectId, repository, taskId, 'commitSubject');
}

/**
 * The pull request Implementation last delivered for this project task (issue #1334)
 * — the `produced_pr_url` of its newest run recording one. SWARM's own answer to "was
 * a pull request ever delivered for this task", so a later dispatch can tell a task
 * whose pull request was closed unmerged (start afresh) from an interrupted run that
 * never delivered one (resume) without a further SCM read. Repository-scoped like
 * {@link findStoredTaskBranch} (issue #1108).
 *
 * `undefined` when no Implementation run of this task recorded a pull request.
 */
export async function findStoredPullRequestUrl(
	projectId: string,
	repository: string,
	taskId: string,
): Promise<string | undefined> {
	const rows = await getDb()
		.select({ url: runs.producedPrUrl })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.taskId, taskId),
				eq(runs.phase, 'implementation'),
				isNotNull(runs.producedPrUrl),
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.url ?? undefined;
}

/** The newest value an Implementation run of this task stored under `key` on its job payload. */
async function findStoredImplementationValue(
	projectId: string,
	repository: string,
	taskId: string,
	key: 'taskBranch' | 'commitSubject',
): Promise<string | undefined> {
	// A literal, not a bound parameter: `jsonb ->> $1` leaves Postgres to guess between
	// the text and integer operators, and `key` is a closed union anyway.
	const field = sql.raw(`'${key}'`);
	const value = sql<string>`${runs.jobPayload} ->> ${field}`;
	const rows = await getDb()
		.select({ value })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.taskId, taskId),
				eq(runs.phase, 'implementation'),
				sql`${runs.jobPayload} ->> ${field} IS NOT NULL`,
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.value ?? undefined;
}

/**
 * Resolve the newest successful Planning scope for this exact
 * project/repository/task. Failed, deferred, unrelated, and pre-scope historical
 * runs are intentionally ignored: absence is evidence we do not have, never
 * evidence of oversized work. Repository-scoped because a same-numbered task in
 * another repository of the project is different work (issue #1108).
 */
export async function getLatestCompletedPlanningScope(
	projectId: string,
	repository: string,
	taskId: string,
): Promise<ProposedScope | undefined> {
	const rows = await getDb()
		.select({ planningScope: runs.planningScope })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.taskId, taskId),
				eq(runs.phase, 'planning'),
				eq(runs.status, 'completed'),
				isNotNull(runs.planningScope),
			),
		)
		.orderBy(desc(runs.completedAt), desc(runs.startedAt))
		.limit(1);
	return rows[0]?.planningScope ?? undefined;
}

/**
 * Every fold-in declaration the completed Review runs of one pull request
 * recorded (issue #953) — the input the merge dispatch settles from
 * (`src/dispatch/absorbed-child-settle.ts`), newest run first and de-duplicated
 * by `url`.
 *
 * **Across runs, not the latest run only.** A fold-in is allowed on either
 * verdict precisely because a re-review is *scoped to the previously requested
 * changes* and would never restate it (ai/ARCHITECTURE.md, Review phase), so the
 * declaration that reaches the merge is routinely one an earlier
 * `request-changes` pass made. Reading only the approving run would silently drop
 * exactly those. Newest-first ordering makes the freshest wording of a card the
 * one that survives de-duplication, which is the same "a later report corrects an
 * earlier one" rule the split note's marker follows.
 *
 * Scoped by repository as well as project: `runs.repository` and `runs.pr_number`
 * together name a pull request, while a project id and a number alone do not once
 * a project spans several repositories (issue #683).
 */
export async function getReviewAbsorbedForPullRequest(
	projectId: string,
	repository: string,
	prNumber: string,
): Promise<ReviewAbsorbed[]> {
	const rows = await getDb()
		.select({ reviewAbsorbed: runs.reviewAbsorbed })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.prNumber, prNumber),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
				isNotNull(runs.reviewAbsorbed),
			),
		)
		.orderBy(desc(runs.completedAt), desc(runs.startedAt));

	const byUrl = new Map<string, ReviewAbsorbed>();
	for (const row of rows) {
		for (const entry of row.reviewAbsorbed ?? []) {
			if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
		}
	}
	return [...byUrl.values()];
}

/**
 * The most recent *completed* Review run of one pull request — the row its
 * merge-automation outcome is recorded on (`reviewMergeOutcome`), read by the
 * operator MCP server's `pr_status` tool through `runs.prStatus` (issue #1342).
 * Completed only, because a Review run that is still running, deferred or failed
 * has no verdict and so no merge outcome to report. Keyed on
 * `(project, repository, pull request)` like
 * {@link getReviewAbsorbedForPullRequest}, for the same multi-repository reason.
 */
export async function getLatestCompletedReviewRunForPullRequest(
	projectId: string,
	repository: string,
	prNumber: string,
): Promise<RunRow | undefined> {
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.prNumber, prNumber),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
			),
		)
		.orderBy(desc(runs.completedAt), desc(runs.startedAt))
		.limit(1);
	return rows[0];
}

/**
 * The *completed* Review run of one pull request that holds review-verdict slot
 * `ordinal` — the run carrying a capped pull request's last verdict, which is the
 * one whose detail page hosts Force re-review (read by `runs.wip`, issue #1379).
 * Newest `completedAt` first, because since issue #1079 a superseded slot and the
 * replacement that reused its ordinal both have a run; the later one is the
 * verdict the pull request is stopped on. Keyed on
 * `(project, repository, pull request)` like
 * {@link getLatestCompletedReviewRunForPullRequest}.
 */
export async function getCompletedReviewRunForOrdinal(
	projectId: string,
	repository: string,
	prNumber: string,
	ordinal: number,
): Promise<RunRow | undefined> {
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.prNumber, prNumber),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
				eq(runs.reviewOrdinal, ordinal),
			),
		)
		.orderBy(desc(runs.completedAt), desc(runs.startedAt))
		.limit(1);
	return rows[0];
}

/**
 * What SWARM's CI agent found on one pull-request head (issue #1488): the
 * `ci_diagnosis` of the newest *completed* Respond-to-CI run of that pull request
 * dispatched on `headSha`, or `undefined` when none recorded one. Read by the
 * once-only shared-check-failure report. Keyed on `(project, repository, pull
 * request)` like {@link getLatestCompletedReviewRunForPullRequest}; no index of its
 * own, since `idx_runs_project_id` and the pull request narrow it to a handful of rows.
 */
export async function findCiDiagnosisForHead(
	projectId: string,
	repository: string,
	prNumber: string,
	headSha: string,
): Promise<CiDiagnosis | undefined> {
	const rows = await getDb()
		.select({ ciDiagnosis: runs.ciDiagnosis })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.prNumber, prNumber),
				eq(runs.phase, 'respond-to-ci'),
				eq(runs.status, 'completed'),
				sql`${runs.ciDiagnosis}->>'headSha' = ${headSha}`,
			),
		)
		.orderBy(desc(runs.completedAt), desc(runs.startedAt))
		.limit(1);
	return rows[0]?.ciDiagnosis ?? undefined;
}

/**
 * The diagnosis kind of the newest `failed` run of this pull request that SWARM
 * wrote to hand it to a person with one of `kinds` (issue #1490) — read by the
 * shared-check repair follow-up to tell a repair pull request SWARM gave up on
 * (the Respond-to-CI fix cap, an approved head whose checks stayed red) from one
 * still in flight. `undefined` when there is none. Keyed like
 * {@link findCiDiagnosisForHead}.
 */
export async function findOperatorHandoffKindForPullRequest(
	projectId: string,
	repository: string,
	prNumber: string,
	kinds: readonly OperatorHandoffDiagnosisKind[],
): Promise<OperatorHandoffDiagnosisKind | undefined> {
	if (kinds.length === 0) return undefined;
	const kind = sql<OperatorHandoffDiagnosisKind>`${runs.failureDiagnosis}->>'kind'`;
	const rows = await getDb()
		.select({ kind })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.repository, repository),
				eq(runs.prNumber, prNumber),
				eq(runs.status, 'failed'),
				inArray(kind, [...kinds]),
			),
		)
		.orderBy(desc(runs.startedAt))
		.limit(1);
	return rows[0]?.kind ?? undefined;
}

/**
 * The project's Review runs whose merge automation recorded `merged`, completed at
 * or after `since`, newest first and at most `limit` of them — the merged pull
 * requests the operator consistency check (`src/dispatch/consistency-check.ts`,
 * issue #1344) looks behind. The window is the Review run's own completion: the
 * runs table records no merge instant, and the merge dispatch follows its approval
 * closely. Narrowed to {@link PipelineRunRow}, whose coordinates name the pull
 * request.
 */
export async function listMergedReviewRunsSince(
	projectId: string,
	since: Date,
	limit: number,
): Promise<PipelineRunRow[]> {
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.phase, 'review'),
				eq(runs.reviewMergeOutcome, 'merged'),
				gte(runs.completedAt, since),
			),
		)
		.orderBy(desc(runs.completedAt))
		.limit(limit);
	return rows.filter(isPipelineRun);
}

/**
 * Whether this project's task has a *completed* run for the given phase — a
 * failed or deferred attempt does not count (issue #247). Implementation's
 * planned/unplanned config selection uses this so a merely-attempted Planning
 * run doesn't make the item look planned.
 */
export async function hasCompletedRunForTask(
	projectId: string,
	taskId: string,
	phase: TriggerPhase,
): Promise<boolean> {
	const rows = await getDb()
		.select({ id: runs.id })
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				eq(runs.taskId, taskId),
				eq(runs.phase, phase),
				eq(runs.status, 'completed'),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Whether this project's task has *any* run row for the given phase — running,
 * failed, or completed. Unlike {@link hasCompletedRunForTask} the status is
 * deliberately ignored: Implementation opens the PR from *inside* its own
 * still-running agent process, so `pull_request opened` arrives while that row
 * is still `running` (see `src/triggers/handlers/review.ts`'s header on that
 * race). The Review trigger's ownership gate uses this as the durable record
 * that SWARM dispatched this work item (issue #397).
 */
export async function hasRunForTask(
	projectId: string,
	taskId: string,
	phase: TriggerPhase,
): Promise<boolean> {
	const rows = await getDb()
		.select({ id: runs.id })
		.from(runs)
		.where(and(eq(runs.projectId, projectId), eq(runs.taskId, taskId), eq(runs.phase, phase)))
		.limit(1);
	return rows.length > 0;
}

export interface ReviewMergeOutcomeUpdate {
	/**
	 * `MergePullRequestOutcome['status']`, or one of the two budget exhaustions —
	 * `'retry-exhausted'` / `'provider-error-exhausted'`
	 * (`src/worker/merge-automation.ts`).
	 */
	status: string;
	message: string;
	/** The merge dispatch attempt this write reports (0 = the dispatch's first attempt). */
	attempt: number;
	/** The head SHA this outcome generation's approval covers. */
	approvedHeadSha: string;
	/**
	 * The head SHA this write *replaces*, when the dispatch itself advanced the
	 * approved head by bringing the pull request up to date with its base (issue
	 * #874). Widens the generation guard below by exactly one value, so the one
	 * write that legitimately changes the generation lands while a superseded
	 * review's leftover attempt — which names neither head — still no-ops.
	 */
	advancedFrom?: string;
}

/**
 * Persist a Review run's provider-neutral merge-automation outcome — written
 * by each attempt of the run's durable merge dispatch
 * (`processMergeAutomationDispatch`, issue #292).
 *
 * The write only lands while the row's `reviewMergeApprovedHeadSha` is either
 * unset or already equal to `input.approvedHeadSha` — i.e. it belongs to the
 * *current* outcome generation. This is the guard against a stale attempt
 * left over from a superseded review (the run row was retried and re-approved
 * a different head in the meantime): its write simply no-ops instead of
 * overwriting the newer generation's outcome. Returns whether the row was
 * updated.
 *
 * `input.advancedFrom` is the one way the generation itself moves on: the merge
 * dispatch that brought a stale head up to date with its base names the head it
 * replaced, so that single write lands and every write after it belongs to the
 * new generation (issue #874).
 */
export async function updateReviewMergeOutcome(
	runId: string,
	input: ReviewMergeOutcomeUpdate,
): Promise<boolean> {
	const rows = await getDb()
		.update(runs)
		.set({
			reviewMergeOutcome: input.status,
			reviewMergeMessage: input.message,
			reviewMergeAttempt: input.attempt,
			reviewMergeApprovedHeadSha: input.approvedHeadSha,
		})
		.where(
			and(
				eq(runs.id, runId),
				or(
					isNull(runs.reviewMergeApprovedHeadSha),
					eq(runs.reviewMergeApprovedHeadSha, input.approvedHeadSha),
					...(input.advancedFrom ? [eq(runs.reviewMergeApprovedHeadSha, input.advancedFrom)] : []),
				),
			),
		)
		.returning({ id: runs.id });
	return rows.length > 0;
}

/** Which pull-request head {@link findApprovedReviewRunForRearm} asks about. */
export interface ApprovedReviewRunForRearmKey {
	projectId: string;
	repository: string;
	prNumber: string;
	headSha: string;
}

/**
 * The latest completed, still-counting Review run that approved this pull
 * request's `headSha` and whose merge stopped with one of `outcomes` — the run a
 * green `checks` event re-arms merge automation for (issue #1128,
 * `rearmMergeAutomationForGreenHead`).
 *
 * Keyed on `reviewMergeApprovedHeadSha`, the head the run's current merge
 * generation covers, so a run whose dispatch advanced onto another head (a base
 * update, issue #874) is no longer re-armed for this one. `outcomes` is passed by
 * the caller because the set of re-armable stops belongs to merge automation, not
 * to this layer.
 */
export async function findApprovedReviewRunForRearm(
	key: ApprovedReviewRunForRearmKey,
	outcomes: readonly string[],
): Promise<{ id: string; taskId: string } | undefined> {
	if (outcomes.length === 0) return undefined;
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
				eq(runs.reviewVerdict, 'approve'),
				eq(runs.projectId, key.projectId),
				eq(runs.repository, key.repository),
				eq(runs.prNumber, key.prNumber),
				eq(runs.reviewMergeApprovedHeadSha, key.headSha),
				isNull(runs.reviewSupersededAt),
				inArray(runs.reviewMergeOutcome, [...outcomes]),
			),
		)
		.orderBy(desc(runs.completedAt))
		.limit(1);
	const run = rows[0];
	if (!run || !isPipelineRun(run)) return undefined;
	return { id: run.id, taskId: run.taskId };
}

/** A still-counting approval parked at a head, as {@link listParkedApprovalsAtMergeHead} returns it. */
export interface ParkedApprovalAtMergeHead {
	id: string;
	/** The head the run reviewed — the key of its review-verdict ledger slot. */
	reviewedHeadSha: string;
}

/**
 * Every completed, still-counting Review run that approved this pull request and
 * whose merge generation is parked at `key.headSha` with one of `outcomes` — the
 * approvals SWARM's own base merge supersedes when it moves the pull request off
 * that head (issue #1445, `src/dispatch/base-push-supersession.ts`).
 *
 * The same filter as {@link findApprovedReviewRunForRearm}, but every match, not
 * the latest: two approvals can be parked at one head (an approval whose merge
 * advanced onto an updated head, and the no-fix hand-back's Review of that head).
 * `reviewedHeadSha` is read off the run's own dispatching event, as
 * {@link findUpdatedHeadReviewRun} reads it, and falls back to the generation's
 * head for a run whose payload names none — the ledger slot is keyed on the
 * reviewed head, never on an advanced one.
 */
export async function listParkedApprovalsAtMergeHead(
	key: ApprovedReviewRunForRearmKey,
	outcomes: readonly string[],
): Promise<ParkedApprovalAtMergeHead[]> {
	if (outcomes.length === 0) return [];
	const reviewedHeadSha = sql<string>`coalesce(${runs.jobPayload} -> 'event' ->> 'headSha', ${runs.reviewMergeApprovedHeadSha})`;
	return getDb()
		.select({ id: runs.id, reviewedHeadSha })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
				eq(runs.reviewVerdict, 'approve'),
				eq(runs.projectId, key.projectId),
				eq(runs.repository, key.repository),
				eq(runs.prNumber, key.prNumber),
				eq(runs.reviewMergeApprovedHeadSha, key.headSha),
				isNull(runs.reviewSupersededAt),
				inArray(runs.reviewMergeOutcome, [...outcomes]),
			),
		)
		.orderBy(asc(runs.completedAt));
}

/** Which pull-request head {@link findUpdatedHeadReviewRun} asks about. */
export type UpdatedHeadReviewRunKey = ApprovedReviewRunForRearmKey;

/** The approving Review run whose merge produced a head, projected for its once-only re-run (issue #1433). */
export interface UpdatedHeadReviewRun {
	id: string;
	/** The head this run's updated-head re-run was last spent on, or `null` while it never was. */
	checksRerunHeadSha: string | null;
	/** When that re-run was requested, or `null` while it never was. */
	checksRerunAt: Date | null;
}

/**
 * The latest completed, still-counting Review run that approved this pull request
 * and whose merge automation brought it up to date onto `headSha` — a head the run
 * did **not** review itself (issue #1433, `src/dispatch/updated-head-checks-rerun.ts`).
 *
 * Keyed on `reviewMergeApprovedHeadSha`, the head the run's current merge
 * generation covers, exactly as {@link findApprovedReviewRunForRearm}; what makes
 * the head an *updated* one is that it differs from the head the run reviewed,
 * read off the run's own dispatching event (`job_payload.event.headSha`). A run
 * whose payload names no head never matches, so a head SWARM cannot tell apart
 * from the reviewed one keeps its ordinary red routing.
 */
export async function findUpdatedHeadReviewRun(
	key: UpdatedHeadReviewRunKey,
): Promise<UpdatedHeadReviewRun | undefined> {
	const reviewedHeadSha = sql`${runs.jobPayload} -> 'event' ->> 'headSha'`;
	const rows = await getDb()
		.select({
			id: runs.id,
			checksRerunHeadSha: runs.reviewMergeChecksRerunHeadSha,
			checksRerunAt: runs.reviewMergeChecksRerunAt,
		})
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.phase, 'review'),
				eq(runs.status, 'completed'),
				eq(runs.reviewVerdict, 'approve'),
				eq(runs.projectId, key.projectId),
				eq(runs.repository, key.repository),
				eq(runs.prNumber, key.prNumber),
				eq(runs.reviewMergeApprovedHeadSha, key.headSha),
				isNull(runs.reviewSupersededAt),
				sql`${reviewedHeadSha} IS NOT NULL`,
				sql`${reviewedHeadSha} <> ${key.headSha}`,
			),
		)
		.orderBy(desc(runs.completedAt))
		.limit(1);
	return rows[0];
}

/**
 * Claim this run's one automatic re-run of the failed checks on `headSha`, the
 * head its merge automation brought up to date (issue #1433). Conditional on the
 * run's merge generation still covering `headSha` and on no re-run having been
 * spent on that head yet, so of every red event that reaches the head exactly one
 * wins; a later base update onto a fresh head can claim again, and a head the
 * generation has moved off never can. Returns whether this call won.
 */
export async function claimUpdatedHeadChecksRerun(
	runId: string,
	headSha: string,
): Promise<boolean> {
	const rows = await getDb()
		.update(runs)
		.set({ reviewMergeChecksRerunHeadSha: headSha, reviewMergeChecksRerunAt: new Date() })
		.where(
			and(
				eq(runs.id, runId),
				eq(runs.reviewMergeApprovedHeadSha, headSha),
				sql`${runs.reviewMergeChecksRerunHeadSha} IS DISTINCT FROM ${headSha}`,
			),
		)
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * Whether this Review run's one updated-head re-run (issue #1433,
 * {@link claimUpdatedHeadChecksRerun}) was spent on `headSha` — what merge
 * automation reads when it settles on that head without merging, to release the
 * claim it kept for the re-run's green.
 */
export async function hasUpdatedHeadChecksRerun(runId: string, headSha: string): Promise<boolean> {
	const rows = await getDb()
		.select({ id: runs.id })
		.from(runs)
		.where(and(eq(runs.id, runId), eq(runs.reviewMergeChecksRerunHeadSha, headSha)))
		.limit(1);
	return rows.length > 0;
}

/**
 * Stamp a Review run's approval as superseded by a head change (issue #1079) —
 * the run-row copy of the ledger's `markReviewVerdictSuperseded`, written by the
 * same merge-dispatch branch (`src/worker/merge-automation.ts`) so the runs list
 * and run detail can tell a pass that spent no cap slot from one that did.
 *
 * Conditional on the row not already being stamped, so a merge retry or a
 * reconciler re-import keeps the first instant. Returns whether a row changed.
 */
export async function markReviewRunSuperseded(runId: string): Promise<boolean> {
	const rows = await getDb()
		.update(runs)
		.set({ reviewSupersededAt: new Date() })
		.where(and(eq(runs.id, runId), isNull(runs.reviewSupersededAt)))
		.returning({ id: runs.id });
	return rows.length > 0;
}

/**
 * Review runs whose merge automation last reported the transient `not-ready`
 * — read once at worker startup by the dispatch reconciler's legacy backfill
 * (`backfillLegacyMergeFollowUps`, `src/dispatch/reconciler.ts`) to import
 * pre-#292 merge-follow-up intent as durable merge dispatches. Rows whose
 * dispatch already exists are skipped there via the dispatch dedup key.
 *
 * Narrowed to {@link PipelineRunRow} (issue #971) so the backfill's repository-scoped
 * project read takes the coordinates verbatim. A maintenance run could never match a
 * Review phase with a merge outcome; the filter is what makes that a fact the
 * compiler knows rather than one the caller has to.
 */
export async function getPendingReviewMergeFollowUps(): Promise<PipelineRunRow[]> {
	const rows = await getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.phase, 'review'),
				eq(runs.reviewMergeOutcome, 'not-ready'),
			),
		);
	return rows.filter(isPipelineRun);
}

/**
 * Upsert the run's captured stdout/stderr. `run_logs.run_id` is unique (one log
 * row per run), so a retry path that re-stores overwrites rather than
 * duplicates — the write stays idempotent.
 */
export async function storeRunLogs(runId: string, stdout: string, stderr: string): Promise<void> {
	await getDb()
		.insert(runLogs)
		.values({ runId, stdout, stderr })
		.onConflictDoUpdate({ target: runLogs.runId, set: { stdout, stderr } });
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value) <= maxBytes) return value;
	return Buffer.from(value)
		.subarray(0, maxBytes)
		.toString('utf8')
		.replace(/\uFFFD$/, '');
}

/**
 * Append ordered CLI events while keeping each attempt below its durable retention
 * cap. `source` names who streamed the batch, which is what ties it to the attempt
 * that produced it ({@link resolveOutputAttempt}, issue #1400); the cap is that
 * attempt's own, so an attempt that floods it cannot silence the next one. Output no
 * attempt matches is kept unattributed under the run-wide cap, as before attempts
 * were recorded. `runs.output_bytes` counts everything stored, and
 * `runs.output_truncated` says whether anything was clipped.
 */
export async function appendRunOutputEvents(
	runId: string,
	events: RunOutputEventInput[],
	source?: RunOutputSource,
): Promise<void> {
	if (events.length === 0) return;
	await getDb().transaction(async (tx) => {
		const rows = await tx
			.select({ outputBytes: runs.outputBytes, outputTruncated: runs.outputTruncated })
			.from(runs)
			.where(eq(runs.id, runId))
			.for('update')
			.limit(1);
		const run = rows[0];
		if (!run) return;
		const attempt = await resolveOutputAttempt(tx, runId, source);
		const capReached = attempt ? attempt.outputTruncated : run.outputTruncated;
		if (capReached) return;

		let remaining = MAX_RUN_OUTPUT_BYTES - (attempt ? attempt.outputBytes : run.outputBytes);
		let storedBytes = 0;
		let truncated = false;
		const retained: RunOutputEventInput[] = [];
		for (const event of events) {
			const content = truncateUtf8(event.content, Math.max(remaining, 0));
			const bytes = Buffer.byteLength(content);
			if (content) retained.push({ ...event, content });
			storedBytes += bytes;
			remaining -= bytes;
			if (content !== event.content || remaining <= 0) {
				truncated = true;
				break;
			}
		}
		if (retained.length > 0)
			await tx
				.insert(runOutputEvents)
				.values(retained.map((e) => ({ ...e, runId, attemptId: attempt?.id ?? null })));
		await tx
			.update(runs)
			.set({
				outputBytes: sql`${runs.outputBytes} + ${storedBytes}`,
				outputTruncated: run.outputTruncated || truncated,
			})
			.where(eq(runs.id, runId));
		if (attempt) {
			await tx
				.update(runAttempts)
				.set({
					outputBytes: sql`${runAttempts.outputBytes} + ${storedBytes}`,
					outputTruncated: truncated,
				})
				.where(eq(runAttempts.id, attempt.id));
		}
	});
}

/**
 * One page of a run's stored output, in order. Each event names the attempt that
 * produced it (`null` when none is recorded); `attemptId` narrows the page to one
 * attempt's output.
 */
export async function getRunOutputEvents(
	runId: string,
	after: number,
	attemptId?: string,
): Promise<{
	events: Array<{
		id: number;
		attemptId: string | null;
		stream: 'stdout' | 'stderr';
		content: string;
		emittedAt: Date;
	}>;
	nextCursor: number;
	hasMore: boolean;
	truncated: boolean;
	retentionBytes: number;
}> {
	const db = getDb();
	const [runRows, events] = await Promise.all([
		db.select({ truncated: runs.outputTruncated }).from(runs).where(eq(runs.id, runId)).limit(1),
		db
			.select({
				id: runOutputEvents.id,
				attemptId: runOutputEvents.attemptId,
				stream: runOutputEvents.stream,
				content: runOutputEvents.content,
				emittedAt: runOutputEvents.emittedAt,
			})
			.from(runOutputEvents)
			.where(
				and(
					eq(runOutputEvents.runId, runId),
					gt(runOutputEvents.id, after),
					attemptId ? eq(runOutputEvents.attemptId, attemptId) : undefined,
				),
			)
			.orderBy(asc(runOutputEvents.id))
			.limit(RUN_OUTPUT_PAGE_SIZE + 1),
	]);
	const page = events.slice(0, RUN_OUTPUT_PAGE_SIZE);
	return {
		events: page,
		nextCursor: page.at(-1)?.id ?? after,
		hasMore: events.length > RUN_OUTPUT_PAGE_SIZE,
		truncated: runRows[0]?.truncated ?? false,
		retentionBytes: MAX_RUN_OUTPUT_BYTES,
	};
}

/**
 * Fail runs still marked `running` for one startup owner. An authenticated
 * worker passes its id; an unfederated worker passes `null` and may reconcile
 * only legacy/local rows with no worker id. Any matched row is a zombie: a
 * phase whose process died before writing its terminal status. Flip it to
 * `failed` with an explanatory `error` and `completedAt`, and return the count
 * reconciled. Best-effort like the rest of run tracking: callers log and
 * continue on error.
 */
export async function failOrphanedRunningRuns(
	reason: string,
	workerId: string | null,
): Promise<number> {
	return await getDb().transaction(async (tx) => {
		const rows = await tx
			.update(runs)
			.set({ status: 'failed', error: reason, completedAt: new Date() })
			.where(
				// The kind filter is a real guard here, not a cosmetic one (issue #971): a
				// maintenance run records the very `worker_id` this sweep narrows on, so a
				// worker's own startup reap would otherwise fail the update run that asked it
				// to restart — the one moment the restart is expected.
				workerId !== null
					? and(
							eq(runs.kind, PIPELINE_RUN_KIND),
							eq(runs.status, 'running'),
							eq(runs.workerId, workerId),
						)
					: and(
							eq(runs.kind, PIPELINE_RUN_KIND),
							eq(runs.status, 'running'),
							isNull(runs.workerId),
						),
			)
			.returning({ id: runs.id });
		await closeSettledRunAttempts(
			tx,
			rows.map((row) => row.id),
		);
		return rows.length;
	});
}

/**
 * Fail every `running` row whose `startedAt` predates `olderThan` — the periodic
 * stale-row reconciliation the worker runs *while serving jobs* (issue #165),
 * the running-worker counterpart to {@link failOrphanedRunningRuns}'s
 * startup-only sweep. Unlike that one it cannot fail *all* `running` rows (a
 * genuinely in-flight phase has one), so it only reaps rows old enough that no
 * live agent could still be behind them: every agent is killed at its wall-clock
 * timeout ({@link resetRunToRunning} keeps `startedAt` per-attempt), so a row
 * still `running` well past the largest configured timeout is a settled phase
 * whose finalize never landed (its process died, but the worker survived). Flip
 * those to `failed` with an explanatory `error`; return the count reconciled.
 * Best-effort like the rest of run tracking: callers log and continue on error.
 *
 * **Deliberately not narrowed to pipeline work** (issue #971), unlike every other
 * filtered reader here: this is the settle-of-last-resort that makes "it settles
 * like any other run" true for a machine that never answers its update, and
 * {@link WORKER_UPDATE_RUN_TIMEOUT_MS} — written into that row's own `timeout_ms` —
 * is what bounds the wait. A machine that answers later corrects the row
 * ({@link settleWorkerUpdateRun}).
 */
export async function failStaleRunningRuns(
	defaultTimeoutMs: number,
	marginMs: number,
	reason: string,
): Promise<number> {
	return await getDb().transaction(async (tx) => {
		const rows = await tx
			.update(runs)
			.set({ status: 'failed', error: reason, completedAt: new Date() })
			.where(
				and(
					eq(runs.status, 'running'),
					sql`${runs.startedAt} < NOW() - (COALESCE(${runs.timeoutMs}, ${defaultTimeoutMs}) + ${marginMs}) * INTERVAL '1 millisecond'`,
				),
			)
			.returning({ id: runs.id });
		await closeSettledRunAttempts(
			tx,
			rows.map((row) => row.id),
		);
		return rows.length;
	});
}

export interface ListRunsFilter {
	projectId?: string;
	/**
	 * Restrict the result to this set of project ids — the authorization scope a
	 * non-admin caller is limited to (#281 task 4). Distinct from the single
	 * `projectId` filter above: `projectId` is a user-chosen filter, `projectIds`
	 * is the accessible-project boundary the API layer imposes. Callers pass a
	 * non-empty array (an empty scope is short-circuited to an empty result
	 * without querying).
	 */
	projectIds?: readonly string[];
	/** One status, or any of several (issue #1339); an empty array means no restriction. */
	status?: RunStatus | readonly RunStatus[];
	/**
	 * Widened past `TriggerPhase` (issue #971) so the list's existing phase filter can
	 * isolate maintenance runs, whose `phase` is the maintenance kind's own name.
	 */
	phase?: TriggerPhase | typeof WORKER_UPDATE_RUN_PHASE;
	/** The run's own `repository`, exact match (issue #1339). */
	repository?: string;
	/** The run's own `task_id`, exact match (issue #1339). */
	taskId?: string;
	/** The pull request the run acted on (`pr_number`), exact match (issue #1339). */
	prNumber?: string;
	/** The worker the run's latest attempt was bound to (issue #1339). */
	workerId?: string;
	/** The agent CLI the run's latest attempt ran on — the `engine` column (issue #1339). */
	cli?: AgentCli;
	/** Only runs started at or after this instant — the list's time window (issue #1182). */
	startedSince?: Date;
	/** Only runs started strictly before this instant (issue #1339). */
	startedBefore?: Date;
	/** Only runs completed at or after this instant; excludes unfinished runs (issue #1339). */
	completedSince?: Date;
	/** Only runs completed strictly before this instant; excludes unfinished runs (issue #1339). */
	completedBefore?: Date;
	/** The timestamp the page is ordered by (issue #1339); `startedAt` when omitted. */
	sort?: ListRunsSort;
	/** The direction of {@link sort} (issue #1339); `desc` (newest first) when omitted. */
	order?: 'asc' | 'desc';
	limit: number;
	offset: number;
}

/** The columns {@link listRunsFromDb} can order by (issue #1339). */
export type ListRunsSort = 'startedAt' | 'completedAt';

/** The longest {@link ListedRunRow.errorSummary} the list carries, ellipsis included. */
export const RUN_ERROR_SUMMARY_MAX_LENGTH = 200;

/**
 * One row of {@link listRunsFromDb}: the stored run plus three list-only facts
 * (issue #1339), each additive so every existing reader of the row keeps working.
 */
export type ListedRunRow = RunRow & {
	/**
	 * The stored `duration_ms`, or — for a settled run that recorded none — the
	 * wall-clock span from `started_at` to `completed_at`. Null while the run has
	 * not finished.
	 */
	durationMs: number | null;
	/**
	 * How many automatic retries the run's current job has spent: the deferred-retry,
	 * automatic-retry and preserved-work-retry counters on its persisted payload
	 * (`src/queue/jobs.ts`). Dependency and worker-eligibility re-checks are waits,
	 * not retries, so they are not counted; a manual Retry now or Reset zeroes them.
	 */
	retryCount: number;
	/**
	 * The first non-blank line of the stored `error`, capped at
	 * {@link RUN_ERROR_SUMMARY_MAX_LENGTH} characters — enough to tell failures apart
	 * in a list without shipping whole logs. Null when the run recorded no error.
	 */
	errorSummary: string | null;
};

/** {@link ListedRunRow.errorSummary} for a stored `error`. */
export function summarizeRunError(error: string | null): string | null {
	if (error === null) return null;
	const line = error
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	if (line === undefined) return null;
	return line.length <= RUN_ERROR_SUMMARY_MAX_LENGTH
		? line
		: `${line.slice(0, RUN_ERROR_SUMMARY_MAX_LENGTH - 1)}…`;
}

/** {@link ListedRunRow.retryCount} for a run's persisted job payload. */
export function runRetryCount(job: SwarmJob | null): number {
	if (!job) return 0;
	return (
		(job.rateLimitRetryAttempt ?? 0) +
		(job.automaticRetryAttempt ?? 0) +
		(job.authRetryAttempt ?? 0) +
		(job.preservedWorkRetryAttempt ?? 0)
	);
}

function toListedRunRow(row: RunRow): ListedRunRow {
	const durationMs =
		row.durationMs ??
		(row.completedAt ? Math.max(0, row.completedAt.getTime() - row.startedAt.getTime()) : null);
	return {
		...row,
		durationMs,
		retryCount: runRetryCount(row.jobPayload),
		errorSummary: summarizeRunError(row.error),
	};
}

/** The conditions each set field of `filter` adds to {@link listRunsFromDb}'s query. */
function listRunsFilterConditions(filter: ListRunsFilter): SQL[] {
	const statuses = typeof filter.status === 'string' ? [filter.status] : (filter.status ?? []);
	const exact: [AnyColumn, string | undefined][] = [
		[runs.projectId, filter.projectId],
		[runs.phase, filter.phase],
		[runs.repository, filter.repository],
		[runs.taskId, filter.taskId],
		[runs.prNumber, filter.prNumber],
		[runs.workerId, filter.workerId],
		[runs.engine, filter.cli],
	];
	// A lower bound is inclusive and an upper bound exclusive, so adjacent windows
	// never count a run twice. A NULL `completed_at` satisfies neither completion bound.
	const bounds: [AnyColumn, typeof gte, Date | undefined][] = [
		[runs.startedAt, gte, filter.startedSince],
		[runs.startedAt, lt, filter.startedBefore],
		[runs.completedAt, gte, filter.completedSince],
		[runs.completedAt, lt, filter.completedBefore],
	];
	const conditions: SQL[] = [];
	if (filter.projectIds && filter.projectIds.length > 0) {
		conditions.push(inArray(runs.projectId, [...filter.projectIds]));
	}
	if (statuses.length > 0) conditions.push(inArray(runs.status, [...statuses]));
	for (const [column, value] of exact) {
		if (value) conditions.push(eq(column, value));
	}
	for (const [column, compare, value] of bounds) {
		if (value) conditions.push(compare(column, value));
	}
	return conditions;
}

/**
 * Paginated, filtered list of runs, newest-started first unless `sort`/`order` say
 * otherwise (issue #1339). `total` is the count of the *filtered* set (not the
 * page), so a UI can render page counts; it runs as a separate query against the
 * same conditions. Every filter narrows the set `total` counts too. Ordering by
 * `completedAt` puts unfinished runs last in either direction, and every order is
 * tie-broken on `id` so a page boundary is stable between two reads.
 *
 * Queue and Runs are complementary read models (issues #279/#316): Queue is
 * the canonical list for waiting dispatches, so Runs hides only a retry-pending
 * attempt — `deferred`, or `checkpointed` (issue #503) — linked to a
 * pending/retry-scheduled dispatch. Retry-pending attempts with no waiting dispatch
 * remain visible as history and for operator recovery.
 *
 * **Deliberately not narrowed by `kind`** (issue #971): this is the runs list, and
 * a maintenance run appearing in it without an operator knowing to look anywhere
 * special is the whole point.
 */
export async function listRunsFromDb(
	filter: ListRunsFilter,
): Promise<{ data: ListedRunRow[]; total: number }> {
	const db = getDb();
	const hasWaitingDispatch = db
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(
			and(eq(dispatches.runId, runs.id), inArray(dispatches.state, ['pending', 'retry-scheduled'])),
		);
	const conditions: SQL[] = [
		or(
			notInArray(runs.status, [...RETRY_PENDING_RUN_STATUSES]),
			notExists(hasWaitingDispatch),
		) as SQL,
	];
	conditions.push(...listRunsFilterConditions(filter));

	const where = and(...conditions);
	const direction = filter.order === 'asc' ? asc : desc;
	// `nulls last` in either direction: a run that has not completed has no place in
	// a completion order. `started_at` is NOT NULL, so its plain order is kept — that
	// is the one `idx_runs_started_at` serves.
	const primary =
		filter.sort === 'completedAt'
			? sql`${runs.completedAt} ${filter.order === 'asc' ? sql`asc` : sql`desc`} nulls last`
			: direction(runs.startedAt);

	const rows = await db
		.select()
		.from(runs)
		.where(where)
		.orderBy(primary, direction(runs.id))
		.limit(filter.limit)
		.offset(filter.offset);
	const totalRows = await db.select({ total: count() }).from(runs).where(where);
	return { data: rows.map(toListedRunRow), total: totalRows[0].total };
}

/**
 * One row per `(project_id, repository, task_id)` — the latest run of each task
 * plus the group's aggregates. The run-side half of the item-liveness read model
 * (issue #840, `src/dispatch/item-liveness.ts`), which folds these onto the unit
 * an operator recognises: a pull request, or a board card.
 */
export interface TaskActivityRow {
	projectId: string;
	repository: string;
	taskId: string;
	/** The group's latest run, by `coalesce(completed_at, started_at)` desc. */
	runId: string;
	phase: string;
	status: string;
	prNumber: string | null;
	prTitle: string | null;
	workItemId: string | null;
	workItemTitle: string | null;
	workItemUrl: string | null;
	producedPrUrl: string | null;
	reviewVerdict: string | null;
	reviewAutomationOutcome: string | null;
	reviewMergeOutcome: string | null;
	/**
	 * The latest run's own `failure_diagnosis.kind` (issue #1203) — a fact about
	 * that run, not the group, which is what the WIP classifier reads beside its
	 * `status`; so it is read off the selected row, unlike `mergedRunCount`.
	 */
	failureDiagnosisKind: string | null;
	/** `max(coalesce(completed_at, started_at))` across the group. */
	lastActivityAt: Date;
	/** How many runs in the group are still `running`. */
	liveRunCount: number;
	/**
	 * How many runs in the group recorded `review_merge_outcome = 'merged'`. A
	 * group aggregate rather than the selected row's own column because this read
	 * returns only the group's *latest* run: a pull request's Review runs all share
	 * `task_id = <pr>`, so a later failed re-review would otherwise hide the merge
	 * an earlier one recorded (issue #879).
	 */
	mergedRunCount: number;
}

/**
 * Every task with run activity since `since`, as {@link TaskActivityRow}s.
 *
 * Four things this read is, deliberately:
 *
 * - **Bounded by `since`.** That is what keeps it cheap and stops years of
 *   finished history filling the view; `idx_runs_started_at` covers the predicate.
 *   A task whose newest run started before the window ages out of the liveness
 *   view rather than being reported forever.
 * - **Grouped on the run's own `repository`** (issue #683), not on the project
 *   alone: a project spanning several repositories answers per repository, so two
 *   repos' identically-numbered work never folds together.
 * - **Run activity only.** A dispatch that settled without producing a run — a
 *   `no-trigger`, a `skipped-duplicate` — is deliberately not "movement": it *is*
 *   the absence of forward progress, which is the thing being detected.
 * - **One row per group, so a terminal fact is aggregated, never read off the
 *   selected row.** The row this returns is the group's *latest* run; any fact the
 *   classifier rests a whole unit on — `mergedRunCount` today — has to be computed
 *   over the group, or a later run of the same task id hides it (issue #879).
 *
 * `projectIds` is the authorization scope, same convention as
 * {@link ListRunsFilter.projectIds}: callers pass a non-empty array, and an empty
 * scope is short-circuited to an empty result without querying.
 */
export async function listTaskActivitySince(input: {
	since: Date;
	projectIds?: readonly string[];
}): Promise<TaskActivityRow[]> {
	// An empty scope is "no accessible project", not "every project": answer it
	// before building a query, so a caller that narrowed to nothing can never be
	// widened back to the whole installation by a missing `inArray` term.
	if (input.projectIds && input.projectIds.length === 0) return [];

	const db = getDb();
	// Pipeline work only (issue #971) — the acceptance criterion stalled detection is
	// named by. A maintenance run belongs to no `(repository, task_id)` unit and would
	// otherwise group under a pair of nulls and be reported as stalled work nobody can
	// act on.
	//
	// Nor is a Resolve problem run ticket work (issue #1395): it shares the failed
	// run's `task_id` but neither picks the task up nor stalls it, so counting it
	// would report a live attempt as the task running, or a failed one as the task
	// stalled.
	const conditions: SQL[] = [
		eq(runs.kind, PIPELINE_RUN_KIND),
		ne(runs.phase, RESOLVE_PROBLEM_PHASE),
		gte(runs.startedAt, input.since),
	];
	if (input.projectIds) {
		conditions.push(inArray(runs.projectId, [...input.projectIds]));
	}
	const where = and(...conditions);

	const activity = db
		.select({
			projectId: runs.projectId,
			repository: runs.repository,
			taskId: runs.taskId,
			// `.mapWith` rather than a bare `sql<Date>`: drizzle's node-postgres driver
			// hands raw SQL its own driver value, and a `timestamp` column arrives as
			// the string `2026-02-02 00:10:00`. Decoding through the column the
			// aggregate is built from is what makes the declared `Date` the runtime
			// type too — the classifier does date arithmetic on it
			// (`src/dispatch/item-liveness.ts`).
			lastActivityAt: sql`max(coalesce(${runs.completedAt}, ${runs.startedAt}))`
				.mapWith(runs.startedAt)
				.as('last_activity_at'),
			liveRunCount: sql<number>`count(*) filter (where ${runs.status} = 'running')::int`.as(
				'live_run_count',
			),
			mergedRunCount:
				sql<number>`count(*) filter (where ${runs.reviewMergeOutcome} = 'merged')::int`.as(
					'merged_run_count',
				),
		})
		.from(runs)
		.where(where)
		.groupBy(runs.projectId, runs.repository, runs.taskId)
		.as('task_activity');

	const rows = await db
		.selectDistinctOn([runs.projectId, runs.repository, runs.taskId], {
			projectId: runs.projectId,
			repository: runs.repository,
			taskId: runs.taskId,
			runId: runs.id,
			phase: runs.phase,
			status: runs.status,
			prNumber: runs.prNumber,
			prTitle: runs.prTitle,
			workItemId: runs.workItemId,
			workItemTitle: runs.workItemTitle,
			workItemUrl: runs.workItemUrl,
			producedPrUrl: runs.producedPrUrl,
			reviewVerdict: runs.reviewVerdict,
			reviewAutomationOutcome: runs.reviewAutomationOutcome,
			reviewMergeOutcome: runs.reviewMergeOutcome,
			failureDiagnosisKind: sql<string | null>`${runs.failureDiagnosis}->>'kind'`,
			lastActivityAt: activity.lastActivityAt,
			liveRunCount: activity.liveRunCount,
			mergedRunCount: activity.mergedRunCount,
		})
		.from(runs)
		.innerJoin(
			activity,
			and(
				eq(runs.projectId, activity.projectId),
				eq(runs.repository, activity.repository),
				eq(runs.taskId, activity.taskId),
			),
		)
		.where(where)
		.orderBy(
			runs.projectId,
			runs.repository,
			runs.taskId,
			desc(sql`coalesce(${runs.completedAt}, ${runs.startedAt})`),
			desc(runs.startedAt),
		);

	// `TaskActivityRow` keeps both coordinates non-nullable — the unit it describes is
	// a `(repository, task_id)` pair, so a row without one is not a unit. With the kind
	// filter above this drops nothing; it is how the declared type stays honest rather
	// than being asserted (issue #971).
	return rows.flatMap((row) =>
		row.repository !== null && row.taskId !== null
			? [{ ...row, repository: row.repository, taskId: row.taskId }]
			: [],
	);
}

/**
 * The run half of one project's pipeline snapshot (issue #1340): every run still
 * moving — `running`, `deferred`, `checkpointed` ({@link UNSETTLED_RUN_STATUSES}) —
 * plus every run that settled as `failed` at or after `failedSince`, newest start
 * first. A run that settled `completed` in the window is not listed, and neither is
 * a canceled one (a `failed` run with a recorded `cancellation`, issue #1482): an
 * operator stopped it, so it is not a failure for a guard to look at. The snapshot
 * reports both as counts ({@link countRunsSettledSinceByStatus}).
 *
 * Unlike {@link listRunsFromDb} a retry-pending run is listed even while a waiting
 * dispatch backs it: the snapshot reports runs and dispatches side by side, linked
 * by the dispatch's `run_id`, rather than splitting them between two screens.
 *
 * Bounded by `limit` because the snapshot is meant as a cheap, periodic call; a
 * caller wanting to know whether the bound bit asks for one row more than it shows.
 */
export async function listSnapshotRunsForProject(
	projectId: string,
	failedSince: Date,
	limit: number,
): Promise<RunRow[]> {
	return getDb()
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.projectId, projectId),
				or(
					inArray(runs.status, [...UNSETTLED_RUN_STATUSES]),
					and(
						eq(runs.status, 'failed'),
						isNull(runs.cancellation),
						gte(runs.completedAt, failedSince),
					),
				),
			),
		)
		.orderBy(desc(runs.startedAt), desc(runs.id))
		.limit(limit);
}

/**
 * The status key a **canceled** run is counted under (issue #1482): a `failed` run
 * carrying a recorded `cancellation` origin — Terminate, a board move to Backlog,
 * or a queued board-driven phase retired by a board move. The row's own status
 * stays `failed` (that is the status a cancellation settles as, and every reader
 * keyed on it is unchanged); only the tallies tell it apart, so an operator's stop
 * does not inflate the failure count. The dashboard's **Canceled** badge reads the
 * same fact (`run.cancellation`).
 */
export const CANCELLED_RUN_STATUS_KEY = 'cancelled';

/**
 * A run's status as the tallies report it — `failed` with a cancellation reads
 * {@link CANCELLED_RUN_STATUS_KEY}. The key is inlined as a literal rather than
 * bound: the expression is both selected and grouped by, and two bound parameters
 * would make Postgres see two different expressions.
 */
const reportedRunStatus = sql<string>`case when ${runs.status} = 'failed' and ${runs.cancellation} is not null then ${sql.raw(`'${CANCELLED_RUN_STATUS_KEY}'`)} else ${runs.status} end`;

/**
 * How many of one project's runs settled at or after `since`, by the status they
 * settled in (issue #1340) — keyed on `completed_at`, which every settle writes
 * (`completed`, `failed`, and the retry-pending `deferred`/`checkpointed` alike) and
 * a retry clears, so a run is counted once, at its latest settle. A canceled run is
 * counted as {@link CANCELLED_RUN_STATUS_KEY}, not `failed` (issue #1482). A status
 * no run settled in is absent rather than zero.
 */
export async function countRunsSettledSinceByStatus(
	projectId: string,
	since: Date,
): Promise<Record<string, number>> {
	const rows = await getDb()
		.select({ status: reportedRunStatus, total: count() })
		.from(runs)
		.where(and(eq(runs.projectId, projectId), gte(runs.completedAt, since)))
		.groupBy(reportedRunStatus);
	return Object.fromEntries(rows.map((row) => [row.status, row.total]));
}

/**
 * The period {@link countRunsByStatusAndPhase} and
 * {@link countMergedPullRequestsByRepository} count over (issue #1345): `since`
 * inclusive, `until` exclusive, the same half-open bounds `runs.list`'s time filters use.
 */
export interface RunStatsRange {
	since: Date;
	until: Date;
}

/** How many of one project's runs a period holds, by status and by phase (issue #1345). */
export interface RunStatusAndPhaseCounts {
	byStatus: Record<string, number>;
	byPhase: Record<string, number>;
}

/**
 * How many of one project's pipeline runs **started** in `range`, by the status
 * each is in now and by its phase (issue #1345) — the operator MCP server's
 * `pipeline_stats` tool, through `runs.stats`. One grouped query over
 * `(status, phase)`, folded into the two tallies here, so both always count the
 * same rows. Keyed on `started_at` because every run has one and a retry never
 * moves it, so a run lands in exactly one period however often it settles.
 * Maintenance runs (`kind <> 'pipeline'`, issue #971) are not pipeline work and are
 * left out. A canceled run is counted as {@link CANCELLED_RUN_STATUS_KEY}, not
 * `failed` (issue #1482). A status or phase no run had is absent rather than zero.
 */
export async function countRunsByStatusAndPhase(
	projectId: string,
	range: RunStatsRange,
): Promise<RunStatusAndPhaseCounts> {
	const rows = await getDb()
		.select({ status: reportedRunStatus, phase: runs.phase, total: count() })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				gte(runs.startedAt, range.since),
				lt(runs.startedAt, range.until),
			),
		)
		.groupBy(reportedRunStatus, runs.phase);
	const byStatus: Record<string, number> = {};
	const byPhase: Record<string, number> = {};
	for (const row of rows) {
		byStatus[row.status] = (byStatus[row.status] ?? 0) + row.total;
		byPhase[row.phase] = (byPhase[row.phase] ?? 0) + row.total;
	}
	return { byStatus, byPhase };
}

/**
 * How many distinct pull requests of one project SWARM's merge automation merged
 * in `range`, per repository (issue #1345). "Merged" is the outcome the durable
 * merge dispatch records on the approving Review run (`review_merge_outcome =
 * 'merged'`), so a pull request a human merged is not counted. The row records no
 * merge instant, so the period is keyed on that Review run's `completed_at` — the
 * approval the merge followed. A pull request is counted once per repository
 * however many of its Review runs carry the outcome. A repository with no merge is
 * absent rather than zero.
 */
export async function countMergedPullRequestsByRepository(
	projectId: string,
	range: RunStatsRange,
): Promise<Record<string, number>> {
	const rows = await getDb()
		.select({ repository: runs.repository, total: countDistinct(runs.prNumber) })
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.projectId, projectId),
				eq(runs.phase, 'review'),
				eq(runs.reviewMergeOutcome, 'merged'),
				isNotNull(runs.repository),
				isNotNull(runs.prNumber),
				gte(runs.completedAt, range.since),
				lt(runs.completedAt, range.until),
			),
		)
		.groupBy(runs.repository);
	return Object.fromEntries(
		rows.flatMap((row) => (row.repository === null ? [] : [[row.repository, row.total]])),
	);
}

/** Resolve a single run by its id. Returns `undefined` when unknown. */
export async function getRunByIdFromDb(id: string): Promise<RunRow | undefined> {
	const rows = await getDb().select().from(runs).where(eq(runs.id, id)).limit(1);
	return rows[0];
}

/**
 * Fetch a run's captured stdout/stderr. Returns `undefined` when the run has no
 * `run_logs` row (a run that succeeded, or failed before its output was stored).
 */
export async function getRunLogsFromDb(
	runId: string,
): Promise<{ stdout: string | null; stderr: string | null } | undefined> {
	const rows = await getDb()
		.select({ stdout: runLogs.stdout, stderr: runLogs.stderr })
		.from(runLogs)
		.where(eq(runLogs.runId, runId))
		.limit(1);
	return rows[0];
}

/** One Resolve problem attempt on a failed run, as that run's detail lists it. */
export interface ResolveProblemAttempt {
	id: string;
	status: string;
	error: string | null;
	startedAt: Date;
	completedAt: Date | null;
}

/**
 * The Resolve problem attempts made on `failedRunId` (`runs.resolves_run_id`, issue
 * #1395), newest first — what the failed run's detail lists.
 */
export async function listResolveProblemAttempts(
	failedRunId: string,
): Promise<ResolveProblemAttempt[]> {
	return getDb()
		.select({
			id: runs.id,
			status: runs.status,
			error: runs.error,
			startedAt: runs.startedAt,
			completedAt: runs.completedAt,
		})
		.from(runs)
		.where(eq(runs.resolvesRunId, failedRunId))
		.orderBy(desc(runs.startedAt));
}

/**
 * One Resolve problem attempt the WIP panel may show against a slot holder (issue
 * #1428) — a {@link ResolveProblemAttempt} plus what it is anchored to.
 */
export interface WipResolveProblemAttemptRow extends ResolveProblemAttempt {
	projectId: string;
	repository: string | null;
	taskId: string | null;
	resolvesRunId: string | null;
	/** The outcome a `completed` attempt's report named (issue #1462); null otherwise. */
	resolveProblemOutcome: ResolveProblemOutcome | null;
}

/**
 * The Resolve problem attempts made on a set of WIP slot holders (issue #1428), in
 * no particular order — the WIP read model picks the newest per holder. A holder is
 * named one of two ways, matching the two anchors an attempt can have (issue #1425):
 *
 *  - `anchorRunIds` — a holder's latest run: every attempt whose `resolves_run_id`
 *    is that run (a run attempt on it, or a ticket attempt anchored to it);
 *  - `tickets` — a holder that has not run: an unanchored attempt
 *    (`resolves_run_id IS NULL`) on the same `(project, repository, task)` started
 *    at or after `since`, the instant its slot opened.
 *
 * Bounded by the holders named, which the sum of the WIP limits bounds. Both empty
 * is answered without a query.
 */
export async function listResolveProblemAttemptsForHolders(input: {
	anchorRunIds: readonly string[];
	tickets: readonly { projectId: string; repository: string; taskId: string; since: Date }[];
}): Promise<WipResolveProblemAttemptRow[]> {
	const { anchorRunIds, tickets } = input;
	if (anchorRunIds.length === 0 && tickets.length === 0) return [];
	const holders: SQL[] = [];
	if (anchorRunIds.length > 0) holders.push(inArray(runs.resolvesRunId, [...anchorRunIds]));
	for (const ticket of tickets) {
		holders.push(
			and(
				isNull(runs.resolvesRunId),
				eq(runs.projectId, ticket.projectId),
				eq(runs.repository, ticket.repository),
				eq(runs.taskId, ticket.taskId),
				gte(runs.startedAt, ticket.since),
			) as SQL,
		);
	}
	return getDb()
		.select({
			id: runs.id,
			projectId: runs.projectId,
			repository: runs.repository,
			taskId: runs.taskId,
			resolvesRunId: runs.resolvesRunId,
			status: runs.status,
			error: runs.error,
			resolveProblemOutcome: runs.resolveProblemOutcome,
			startedAt: runs.startedAt,
			completedAt: runs.completedAt,
		})
		.from(runs)
		.where(and(eq(runs.phase, RESOLVE_PROBLEM_PHASE), or(...holders)));
}

/**
 * Failed pipeline runs that nothing has picked up since they settled — the
 * candidates the Resolve problem trigger dispatches an attempt for (issue #1396,
 * `../../dispatch/resolve-problem-trigger.ts`, which owns the delay and the
 * project opt-in). A run is returned only while all of these hold:
 *
 *  - it is `kind = 'pipeline'`, `status = 'failed'` — never `deferred`/`checkpointed`,
 *    which retry by themselves — and not itself a Resolve problem run;
 *  - it completed in `[since, settledBefore]`, and its project is in `projectIds`;
 *  - it has recovered in no way of its own: no `next_retry_at` still ahead, no
 *    non-terminal dispatch for the run, and no Reset ever begun on it
 *    (`reset_started_at`) — a Reset is an operator's hand on the run, and the window
 *    between its stamp and its replacement dispatch must not be raced;
 *  - its task or pull request was not picked up: no non-terminal dispatch and no
 *    run started after it for the same `(repository, task)` or `(repository, PR)`.
 *    Resolve problem dispatches and runs do not count;
 *  - no Resolve problem attempt exists for it — a run linked by `resolves_run_id`,
 *    or a dispatch already holding its `resolve-problem:<runId>` dedup key (one
 *    whose claim declined to run left no run behind, and re-offering it every pass
 *    would only meet the dedup conflict again);
 *  - nobody cancelled it: no recorded cancellation origin (`runs.cancellation`,
 *    issue #1453). Dashboard/API Terminate and the board move to Backlog are an
 *    operator's own stop, and restarting the run is their call — at any age;
 *  - it is not a deliberate hand-off to a person: its `failure_diagnosis.kind` is
 *    not one of `OPERATOR_HANDOFF_DIAGNOSIS_KINDS` (issue #1462) — the run SWARM
 *    wrote to say a person must act, which Resolve problem never attempts.
 *
 * `projectIds` is the scope; an empty one is answered without a query.
 */
export async function listUnrecoveredFailedRuns(options: {
	projectIds: readonly string[];
	settledBefore: Date;
	since: Date;
}): Promise<PipelineRunRow[]> {
	const { projectIds, settledBefore, since } = options;
	if (projectIds.length === 0) return [];
	const db = getDb();
	const activeStates = ['pending', 'leased', 'running', 'retry-scheduled'];
	const sameTaskOrPr = (taskId: AnyColumn, repository: AnyColumn, prNumber: AnyColumn): SQL =>
		and(
			or(isNull(repository), eq(repository, runs.repository)),
			or(eq(taskId, runs.taskId), and(isNotNull(runs.prNumber), eq(prNumber, runs.prNumber))),
		) as SQL;

	const activeDispatchForRun = db
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(and(eq(dispatches.runId, runs.id), inArray(dispatches.state, activeStates)));
	const activeDispatchForTask = db
		.select({ id: dispatches.id })
		.from(dispatches)
		.where(
			and(
				eq(dispatches.projectId, runs.projectId),
				inArray(dispatches.state, activeStates),
				or(isNull(dispatches.phase), ne(dispatches.phase, RESOLVE_PROBLEM_PHASE)),
				sameTaskOrPr(dispatches.taskId, dispatches.repository, dispatches.prNumber),
			),
		);
	const newer = alias(runs, 'newer_run');
	const newerRunForTask = db
		.select({ id: newer.id })
		.from(newer)
		.where(
			and(
				eq(newer.projectId, runs.projectId),
				eq(newer.kind, PIPELINE_RUN_KIND),
				ne(newer.id, runs.id),
				ne(newer.phase, RESOLVE_PROBLEM_PHASE),
				gt(newer.startedAt, runs.startedAt),
				sameTaskOrPr(newer.taskId, newer.repository, newer.prNumber),
			),
		);
	const attempt = alias(runs, 'resolve_problem_attempt');
	const existingAttemptRun = db
		.select({ id: attempt.id })
		.from(attempt)
		.where(eq(attempt.resolvesRunId, runs.id));
	const existingAttemptDispatch = db
		.select({ id: dispatches.id })
		.from(dispatches)
		// `resolveProblemDedupKey` (`../../dispatch/resolve-problem-keys.ts`), spelled in SQL.
		.where(eq(dispatches.dedupKey, sql`'resolve-problem:' || ${runs.id}::text`));

	const rows = await db
		.select()
		.from(runs)
		.where(
			and(
				eq(runs.kind, PIPELINE_RUN_KIND),
				eq(runs.status, 'failed'),
				ne(runs.phase, RESOLVE_PROBLEM_PHASE),
				inArray(runs.projectId, [...projectIds]),
				isNotNull(runs.repository),
				isNotNull(runs.taskId),
				gte(runs.completedAt, since),
				lte(runs.completedAt, settledBefore),
				or(isNull(runs.nextRetryAt), lte(runs.nextRetryAt, sql`now()`)),
				isNull(runs.resetStartedAt),
				isNull(runs.cancellation),
				or(
					isNull(runs.failureDiagnosis),
					notInArray(sql`${runs.failureDiagnosis}->>'kind'`, [...OPERATOR_HANDOFF_DIAGNOSIS_KINDS]),
				),
				notExists(activeDispatchForRun),
				notExists(activeDispatchForTask),
				notExists(newerRunForTask),
				notExists(existingAttemptRun),
				notExists(existingAttemptDispatch),
			),
		)
		.orderBy(asc(runs.completedAt), asc(runs.id));
	return rows.filter(isPipelineRun);
}
