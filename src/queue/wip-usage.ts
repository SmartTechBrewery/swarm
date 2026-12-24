/**
 * The WIP-usage read model (issue #1192) — what the dashboard shows of each
 * repository's WIP limit (issue #1185): `in flight / limit`, how many new tickets
 * wait for a slot, and what every slot holder is doing — above all, which holders
 * are waiting on the **operator**, so a full limit never looks like a hung SWARM.
 *
 * Pure and connection-free, exactly like `./queued-runs.ts` and
 * `../dispatch/item-liveness.ts`: the repositories own the reads (`listWipSlots`,
 * `countWipLimitWaitsByRepository`, `listTaskActivitySince`,
 * `listActiveDispatchTaskRefs`) and everything here folds already-loaded rows.
 *
 * **"Waiting on the operator" is derived, never persisted.** It is the item-liveness
 * classifier's own verdict on the holder's units — its card (`work-item`, the slot's
 * task id) and, once a pull request-driven phase recorded one, its pull request
 * (`pull-request`, the slot's `pr_number`) — so it cannot drift from what the
 * Stalled view says about the same work, and nothing has to be un-set when the
 * ticket moves again. A holder's state, first match wins:
 *
 * 1. A live run in either unit → `running`.
 * 2. A non-terminal dispatch for either unit → `waiting-on-pipeline` (queued for a
 *    worker, a CI re-check, a retry inside its budget). Matched on the holder's own
 *    keys, not through a folded unit, so a ticket whose first dispatch is still
 *    waiting for a worker — no run row yet — reads as queued, not stalled. The
 *    ticket's own `wip-limit` wait is excluded: that is the wait this panel
 *    explains, not movement. A forced review's dispatch counts here too, so a
 *    Force re-review reads as the pipeline's again straight away.
 * 2b. The holder's pull request is stopped by the review cap on an approval merge
 *    automation refused (`cappedPullRequests`, issue #1379) → `waiting-on-operator`
 *    (`review-cap-reached`), carrying `actionRunId` — the capped Review run whose
 *    detail page hosts Force re-review. Read from the **pull request's** review
 *    ledger rather than from its latest run, because that cap fires on a webhook
 *    (the `pr-review` trigger's cap gate skips) and records no run: the latest run
 *    is usually a later Resolve conflicts or Respond-to-CI that moved the head and
 *    completed, which rule 7 would read as the pipeline's. The loader
 *    (`../dispatch/wip-usage-loader.ts`, shared by the API and Resolve problem's
 *    sweep since issue #1425) resolves the fact on exactly the terms the run-detail callout (`isCapSpentApproval`)
 *    is shown on — allowance spent, no outstanding grant, no review in flight
 *    above the last verdict, and that verdict an `approve` with merge outcome
 *    `not-eligible` — so this panel and the detail page cannot disagree. The
 *    `request-changes` cap stop is not this rule's: it is recorded on the run
 *    itself and stays rule 5's.
 * 3. The unit that moved last (the pull request on a tie) decides the rest. No run
 *    and no dispatch inside the lookback reads as liveness would read silence: `settling`
 *    for {@link ITEM_STALL_AFTER_MS} after the slot opened, `stalled` after.
 * 4. Its latest run `failed` with nothing queued → `waiting-on-operator` (`failed`):
 *    nothing will retry it. **Except** a Review abandoned while the head's checks
 *    were still running, recorded as `failure_diagnosis.kind =
 *    'review-waiting-for-checks'` (issue #1203): the completed-checks event resumes
 *    it by itself, so it falls through to the rules below — `waiting-on-pipeline`
 *    (`waiting-for-checks`) inside the liveness grace window, `stalled` after it.
 *    That rests on the recorded kind, never on parsing the run's `error`. A run a
 *    user terminated (`failure_diagnosis.kind = 'user-terminated'`) in a
 *    board-driven phase (Planning or Implementation) reads as `terminated` rather
 *    than `failed` (issue #1361), so the badge can name the action that restarts
 *    it: moving the card out of its start column and back, which starts a new run
 *    rather than reusing the terminated one. A terminated pull request-driven run
 *    (Review, Respond-to-review, Respond-to-CI, Resolve-conflicts) stays `failed`:
 *    a board move dispatches only the column's own board phase, so it would not
 *    restart that run.
 * 5. Liveness `awaiting-human` → `waiting-on-operator`, naming which recorded
 *    hand-off (`awaitingHumanCause`: review cap reached, plan awaiting greenlight,
 *    approved and awaiting merge).
 * 6. Liveness `stalled` → `waiting-on-operator` (`stalled`).
 * 7. Anything else (`handed-off`, `settling`, `merged`) → `waiting-on-pipeline`.
 *
 * A `waiting-on-operator` holder also says whether Resolve problem has taken it on
 * (issue #1428): {@link foldResolveProblemAttempts} folds the attempt on its current
 * situation onto the classified entries. It runs after the classification, not
 * inside it, because which attempts belong to a holder depends on what the
 * classification decided — its state and its latest run — and an attempt is never
 * ticket activity, so it cannot change that verdict.
 *
 * Operator dismissals are deliberately **not** folded in: a dismissal hides a unit
 * from the Stalled view, but a ticket still holding a slot still blocks its
 * repository, and freeing that slot is exactly what the operator is needed for.
 */

import { z } from 'zod';
import type {
	ActiveDedupDispatch,
	ActiveDispatchTaskRef,
} from '../db/repositories/dispatchesRepository.js';
import type {
	TaskActivityRow,
	WipResolveProblemAttemptRow,
} from '../db/repositories/runsRepository.js';
import type { WipSlotRow } from '../db/repositories/wipSlotsRepository.js';
import {
	AwaitingHumanCauseSchema,
	awaitingHumanCause,
	BOARD_PHASES,
	classifyItemLiveness,
	dispatchKey,
	foldLivenessUnits,
	ITEM_STALL_AFTER_MS,
	type ItemLivenessPolicy,
	type ItemLivenessUnit,
	livenessUnitKeysForDispatch,
} from '../dispatch/item-liveness.js';
import {
	resolveProblemDedupKey,
	resolveProblemTicketDedupKey,
} from '../dispatch/resolve-problem-keys.js';
import { SharedCheckRepairSchema } from '../dispatch/shared-check-repair-state.js';
import type { FailureDiagnosisKind } from '../worker/failure-diagnosis.js';

/** What one slot holder is doing, as the operator needs to read it. */
export const WipTicketStateSchema = z.enum([
	'running',
	'waiting-on-pipeline',
	'waiting-on-operator',
]);
export type WipTicketState = z.infer<typeof WipTicketStateSchema>;

/** Why a `waiting-on-operator` holder waits on the operator. */
export const WipOperatorReasonSchema = z.enum([
	...AwaitingHumanCauseSchema.options,
	'stalled',
	'failed',
	'terminated',
]);
export type WipOperatorReason = z.infer<typeof WipOperatorReasonSchema>;

/** Why a `waiting-on-pipeline` holder waits, when there is something more specific to say. */
export const WipPipelineReasonSchema = z.enum(['waiting-for-checks']);
export type WipPipelineReason = z.infer<typeof WipPipelineReasonSchema>;

/**
 * What a Resolve problem attempt on a waiting holder concluded (issue #1428).
 * `handed-off` (issue #1462): the attempt diagnosed the situation and a person
 * must act — a completed run, told apart from `resolved` by its recorded outcome.
 */
export const WipResolveProblemStateSchema = z.enum([
	'queued',
	'running',
	'resolved',
	'handed-off',
	'unresolved',
]);
export type WipResolveProblemState = z.infer<typeof WipResolveProblemStateSchema>;

/**
 * The Resolve problem attempt made on a `waiting-on-operator` holder's *current*
 * situation (issue #1428) — see {@link foldResolveProblemAttempts}.
 */
export const WipResolveProblemSchema = z.object({
	/** The attempt run; absent while the attempt is only queued. */
	runId: z.string().optional(),
	state: WipResolveProblemStateSchema,
	/**
	 * `unresolved` and `handed-off` only: the run's own headline — its summary (for
	 * `handed-off`, what the person should do) and the actions it tried.
	 */
	message: z.string().optional(),
	/** ISO 8601 — when the attempt was queued, started, or settled. */
	at: z.string(),
});
export type WipResolveProblem = z.infer<typeof WipResolveProblemSchema>;

/** One ticket holding a slot. */
export const WipTicketSchema = z.object({
	taskId: z.string(),
	workItemId: z.string().optional(),
	workItemTitle: z.string().optional(),
	workItemUrl: z.string().optional(),
	/** The phase whose admission opened the slot — `planning` or `implementation`. */
	openedPhase: z.string(),
	/** ISO 8601 — when the ticket took its slot. */
	openedAt: z.string(),
	state: WipTicketStateSchema,
	/** `waiting-on-operator` only. */
	operatorReason: WipOperatorReasonSchema.optional(),
	/** `waiting-on-pipeline` only. */
	pipelineReason: WipPipelineReasonSchema.optional(),
	/**
	 * `waiting-on-operator` only: the run whose detail page carries the action that
	 * moves the ticket again — today the capped Review run hosting Force re-review
	 * (rule 2b, issue #1379).
	 */
	actionRunId: z.string().optional(),
	/** The phase of the latest run in the deciding unit, when there is one. */
	phase: z.string().optional(),
	/** The ticket's pull request, once a pull request-driven phase recorded one. */
	prNumber: z.string().optional(),
	/**
	 * That pull request's web URL in the project's own provider grammar, resolved by
	 * the API layer exactly as `runs.stalled` resolves `StalledItem.prUrl`.
	 */
	prUrl: z.string().optional(),
	/** ISO 8601 — when the deciding unit last moved, when it has run at all. */
	lastActivityAt: z.string().optional(),
	/**
	 * The latest run in the deciding unit, when there is one — what a Resolve problem
	 * attempt on this holder anchors to (issue #1425). Never a Resolve problem run:
	 * those are not ticket activity (`listTaskActivitySince`).
	 */
	latestRunId: z.string().optional(),
	/**
	 * `waiting-on-operator` only: the Resolve problem attempt on this situation, when
	 * one exists (issue #1428). Folded on by {@link foldResolveProblemAttempts}.
	 */
	resolveProblem: WipResolveProblemSchema.optional(),
	/**
	 * `waiting-on-operator` only, when the latest run is a shared check failure's
	 * report: that episode's base-branch repair (issue #1493). Folded on by the API
	 * layer (`runs.wip`) from the episode row, never by this read model.
	 */
	sharedCheckRepair: SharedCheckRepairSchema.optional(),
});
export type WipTicket = z.infer<typeof WipTicketSchema>;

/** The `runs.wip` API/UI contract — Zod is the source of truth for this shape. */
export const WipUsageEntrySchema = z.object({
	projectId: z.string(),
	/** `owner/repo` — the scoped repository the slots were taken in. */
	repository: z.string(),
	/** The repository's resolved limit (`resolveWipLimit`). */
	limit: z.number().int().positive(),
	inFlight: z.number().int().nonnegative(),
	/** How many new tickets wait as `wip-limit` for a slot. */
	waiting: z.number().int().nonnegative(),
	/** The slot holders, oldest slot first. */
	tickets: z.array(WipTicketSchema),
});
export type WipUsageEntry = z.infer<typeof WipUsageEntrySchema>;

/** One repository's `wip-limit` waiter count (`countWipLimitWaitsByRepository`). */
export interface WipWaiterCount {
	projectId: string;
	repository: string;
	count: number;
}

/**
 * A pull request the review cap stopped on a refused approval (rule 2b, issue
 * #1379), resolved by the loader (`../dispatch/wip-usage-loader.ts`) from the pull
 * request's review ledger.
 */
export interface WipCappedPullRequest {
	projectId: string;
	repository: string;
	prNumber: string;
	/** The completed Review run holding the last verdict — where Force re-review lives. */
	runId: string;
}

export interface WipUsageInput {
	slots: readonly WipSlotRow[];
	waiters: readonly WipWaiterCount[];
	/** The repository's resolved limit — the caller holds the project records. */
	limitFor: (projectId: string, repository: string) => number;
	activity: readonly TaskActivityRow[];
	activeDispatches: readonly ActiveDispatchTaskRef[];
	/** Keyed by project id; a missing project gets the pipeline's own defaults. */
	policies: Readonly<Record<string, ItemLivenessPolicy>>;
	/**
	 * Pull requests stopped by the review cap on a refused approval (rule 2b).
	 * Required, so a call site that forgets the ledger fails to compile rather than
	 * silently reading every such ticket as the pipeline's.
	 */
	cappedPullRequests: readonly WipCappedPullRequest[];
	now?: Date;
}

/** Not a byte a project id, repository slug, or task id can contain. */
const KEY_SEPARATOR = '\u0000';

/** The diagnosis an abandoned Review records when the head's checks were still running. */
const WAITING_FOR_CHECKS_KIND: FailureDiagnosisKind = 'review-waiting-for-checks';

/**
 * The diagnosis a run terminated by a user records (`runs.terminate`). Read as
 * `terminated` only for a board-driven phase, the one a board move restarts.
 */
const TERMINATED_KIND: FailureDiagnosisKind = 'user-terminated';

const DEFAULT_POLICY: ItemLivenessPolicy = {
	planningAutoAdvance: false,
	autoMergeRepositories: [],
};

function key(...parts: string[]): string {
	return parts.join(KEY_SEPARATOR);
}

interface HolderVerdict {
	state: WipTicketState;
	operatorReason?: WipOperatorReason;
	pipelineReason?: WipPipelineReason;
	actionRunId?: string;
	decidingUnit?: ItemLivenessUnit;
}

/**
 * Why a failed latest run waits on the operator (rule 4): `terminated` only for a
 * board-driven run a user terminated, the one a board move restarts; `failed`
 * otherwise.
 */
function failedRunReason(latest: ItemLivenessUnit['latest']): WipOperatorReason {
	return latest.failureDiagnosisKind === TERMINATED_KIND && BOARD_PHASES.has(latest.phase)
		? 'terminated'
		: 'failed';
}

/**
 * The holder's state from its folded units — the rule list in this module's header.
 * `hasActiveDispatch` is matched on the holder's own keys rather than read off its
 * units: a unit exists only once a run does, and a first dispatch can wait for a
 * worker long before that. `capped` is rule 2b's fact for the holder's pull request.
 */
function classifyHolder(
	slot: WipSlotRow,
	units: readonly ItemLivenessUnit[],
	hasActiveDispatch: boolean,
	capped: WipCappedPullRequest | undefined,
	policy: ItemLivenessPolicy,
	now: Date,
): HolderVerdict {
	const decidingUnit = units.reduce<ItemLivenessUnit | undefined>((best, unit) => {
		if (!best) return unit;
		const delta = unit.lastActivityAt.getTime() - best.lastActivityAt.getTime();
		return delta > 0 || (delta === 0 && unit.unit === 'pull-request') ? unit : best;
	}, undefined);

	if (units.some((unit) => unit.liveRunCount > 0)) return { state: 'running', decidingUnit };
	if (hasActiveDispatch) return { state: 'waiting-on-pipeline', decidingUnit };
	if (capped) {
		return {
			state: 'waiting-on-operator',
			operatorReason: 'review-cap-reached',
			actionRunId: capped.runId,
			decidingUnit,
		};
	}
	if (!decidingUnit) {
		return now.getTime() - slot.openedAt.getTime() < ITEM_STALL_AFTER_MS
			? { state: 'waiting-on-pipeline' }
			: { state: 'waiting-on-operator', operatorReason: 'stalled' };
	}
	const waitingForChecks =
		decidingUnit.latest.status === 'failed' &&
		decidingUnit.latest.failureDiagnosisKind === WAITING_FOR_CHECKS_KIND;
	if (decidingUnit.latest.status === 'failed' && !waitingForChecks) {
		return {
			state: 'waiting-on-operator',
			operatorReason: failedRunReason(decidingUnit.latest),
			decidingUnit,
		};
	}
	const liveness = classifyItemLiveness(decidingUnit, policy, now);
	if (liveness === 'awaiting-human') {
		const cause = awaitingHumanCause(decidingUnit, policy);
		return {
			state: 'waiting-on-operator',
			...(cause ? { operatorReason: cause } : {}),
			decidingUnit,
		};
	}
	if (liveness === 'stalled') {
		return { state: 'waiting-on-operator', operatorReason: 'stalled', decidingUnit };
	}
	return {
		state: 'waiting-on-pipeline',
		...(waitingForChecks && liveness === 'settling'
			? { pipelineReason: 'waiting-for-checks' as const }
			: {}),
		decidingUnit,
	};
}

function toTicket(slot: WipSlotRow, verdict: HolderVerdict): WipTicket {
	const latest = verdict.decidingUnit?.latest;
	return WipTicketSchema.parse({
		taskId: slot.taskId,
		...(slot.workItemId ? { workItemId: slot.workItemId } : {}),
		...(slot.workItemTitle ? { workItemTitle: slot.workItemTitle } : {}),
		...(slot.workItemUrl ? { workItemUrl: slot.workItemUrl } : {}),
		openedPhase: slot.openedPhase,
		openedAt: slot.openedAt.toISOString(),
		state: verdict.state,
		...(verdict.operatorReason ? { operatorReason: verdict.operatorReason } : {}),
		...(verdict.pipelineReason ? { pipelineReason: verdict.pipelineReason } : {}),
		...(verdict.actionRunId ? { actionRunId: verdict.actionRunId } : {}),
		...(latest ? { phase: latest.phase, latestRunId: latest.runId } : {}),
		...(slot.prNumber ? { prNumber: slot.prNumber } : {}),
		...(verdict.decidingUnit
			? { lastActivityAt: verdict.decidingUnit.lastActivityAt.toISOString() }
			: {}),
	});
}

/**
 * The read model's entry point: one entry per `(project, repository)` holding a slot
 * or a `wip-limit` waiter, ordered by project then repository, each holder
 * classified by the rules above.
 */
export function toWipUsage(input: WipUsageInput): WipUsageEntry[] {
	const now = input.now ?? new Date();
	const activeDispatches = input.activeDispatches.filter((ref) => ref.waitReason !== 'wip-limit');
	const activeDispatchKeys = new Set(
		activeDispatches.flatMap((ref) => livenessUnitKeysForDispatch(ref)),
	);
	const units = new Map<string, ItemLivenessUnit>();
	for (const unit of foldLivenessUnits(input.activity, activeDispatches, [])) {
		units.set(key(unit.projectId, unit.repository, unit.unit, unit.reference), unit);
	}

	const capped = new Map(
		input.cappedPullRequests.map((pr) => [key(pr.projectId, pr.repository, pr.prNumber), pr]),
	);

	const entries = new Map<string, WipUsageEntry>();
	const entryFor = (projectId: string, repository: string): WipUsageEntry => {
		const entryKey = key(projectId, repository);
		let entry = entries.get(entryKey);
		if (!entry) {
			entry = {
				projectId,
				repository,
				limit: input.limitFor(projectId, repository),
				inFlight: 0,
				waiting: 0,
				tickets: [],
			};
			entries.set(entryKey, entry);
		}
		return entry;
	};

	const slots = [...input.slots].sort(
		(a, b) => a.openedAt.getTime() - b.openedAt.getTime() || a.taskId.localeCompare(b.taskId),
	);
	for (const slot of slots) {
		const entry = entryFor(slot.projectId, slot.repository);
		const holderUnits = [
			units.get(key(slot.projectId, slot.repository, 'work-item', slot.taskId)),
			slot.prNumber
				? units.get(key(slot.projectId, slot.repository, 'pull-request', slot.prNumber))
				: undefined,
		].filter((unit): unit is ItemLivenessUnit => unit !== undefined);
		const hasActiveDispatch =
			activeDispatchKeys.has(dispatchKey(slot.projectId, 'work-item', slot.taskId)) ||
			(slot.prNumber !== null &&
				activeDispatchKeys.has(dispatchKey(slot.projectId, 'pull-request', slot.prNumber)));
		const policy = input.policies[slot.projectId] ?? DEFAULT_POLICY;
		entry.inFlight += 1;
		const cappedPullRequest = slot.prNumber
			? capped.get(key(slot.projectId, slot.repository, slot.prNumber))
			: undefined;
		entry.tickets.push(
			toTicket(
				slot,
				classifyHolder(slot, holderUnits, hasActiveDispatch, cappedPullRequest, policy, now),
			),
		);
	}
	for (const waiter of input.waiters) {
		if (waiter.count > 0) entryFor(waiter.projectId, waiter.repository).waiting += waiter.count;
	}

	return [...entries.values()]
		.map((entry) => WipUsageEntrySchema.parse(entry))
		.sort(
			(a, b) => a.projectId.localeCompare(b.projectId) || a.repository.localeCompare(b.repository),
		);
}

/**
 * The holders whose Resolve problem attempts the loader reads (issue #1428): every
 * `waiting-on-operator` holder, named by its anchor exactly as the attempt is
 * (issue #1425) — its latest run when it has one, else its slot (`since` = the
 * instant the slot opened) — plus the dedup key a queued attempt on it holds.
 */
export interface WipResolveProblemHolders {
	anchorRunIds: string[];
	tickets: { projectId: string; repository: string; taskId: string; since: Date }[];
	dedupKeys: string[];
}

/** The dedup key a Resolve problem attempt on this holder's situation is queued under. */
function holderDedupKey(entry: WipUsageEntry, ticket: WipTicket): string {
	return ticket.latestRunId
		? resolveProblemDedupKey(ticket.latestRunId)
		: resolveProblemTicketDedupKey({
				projectId: entry.projectId,
				repository: entry.repository,
				taskId: ticket.taskId,
				slotOpenedAt: ticket.openedAt,
			});
}

export function resolveProblemAttemptHolders(
	entries: readonly WipUsageEntry[],
): WipResolveProblemHolders {
	const holders: WipResolveProblemHolders = { anchorRunIds: [], tickets: [], dedupKeys: [] };
	for (const entry of entries) {
		for (const ticket of entry.tickets) {
			if (ticket.state !== 'waiting-on-operator') continue;
			if (ticket.latestRunId) holders.anchorRunIds.push(ticket.latestRunId);
			else {
				holders.tickets.push({
					projectId: entry.projectId,
					repository: entry.repository,
					taskId: ticket.taskId,
					since: new Date(ticket.openedAt),
				});
			}
			holders.dedupKeys.push(holderDedupKey(entry, ticket));
		}
	}
	return holders;
}

/** The loader's two reads for {@link foldResolveProblemAttempts}. */
export interface WipResolveProblemAttempts {
	/** Resolve problem runs on the holders (`listResolveProblemAttemptsForHolders`). */
	runs: readonly WipResolveProblemAttemptRow[];
	/** Non-terminal dispatches holding the holders' dedup keys. */
	queued: readonly ActiveDedupDispatch[];
}

/**
 * A run's status as the attempt's conclusion; a retry pending reads as queued again.
 * A completed run whose report named `handed-off` reads as that (issue #1462).
 */
function attemptState(
	status: string,
	outcome: WipResolveProblemAttemptRow['resolveProblemOutcome'],
): WipResolveProblemState {
	switch (status) {
		case 'completed':
			return outcome === 'handed-off' ? 'handed-off' : 'resolved';
		case 'failed':
			return 'unresolved';
		case 'deferred':
		case 'checkpointed':
			return 'queued';
		default:
			return 'running';
	}
}

function attemptFromRun(run: WipResolveProblemAttemptRow): WipResolveProblem {
	const state = attemptState(run.status, run.resolveProblemOutcome);
	const at = state === 'running' ? run.startedAt : (run.completedAt ?? run.startedAt);
	return {
		runId: run.id,
		state,
		...((state === 'unresolved' || state === 'handed-off') && run.error
			? { message: run.error }
			: {}),
		at: at.toISOString(),
	};
}

/**
 * Fold Resolve problem attempts onto the `waiting-on-operator` holders (issue
 * #1428), so the panel says whether one exists for the holder's **current** stuck
 * situation and what it concluded. An attempt belongs to that situation only when
 * it carries the same anchor the sweep would give it today: `resolves_run_id` = the
 * holder's latest run, or — for a holder that has not run — no anchor, the holder's
 * own `(project, repository, task)`, started no earlier than its slot opened. An
 * attempt on an earlier latest run or an earlier slot is a previous situation and
 * is not shown. The newest matching run wins; with none, a non-terminal dispatch
 * under the holder's dedup key reads as `queued`. Every other holder is returned
 * unchanged. Pure — the reads are the loader's (`../dispatch/wip-usage-loader.ts`).
 */
export function foldResolveProblemAttempts(
	entries: readonly WipUsageEntry[],
	attempts: WipResolveProblemAttempts,
): WipUsageEntry[] {
	const queued = new Map(attempts.queued.map((dispatch) => [dispatch.dedupKey, dispatch]));
	return entries.map((entry) => ({
		...entry,
		tickets: entry.tickets.map((ticket) => {
			if (ticket.state !== 'waiting-on-operator') return ticket;
			const openedAt = Date.parse(ticket.openedAt);
			const newest = attempts.runs
				.filter((run) =>
					ticket.latestRunId
						? run.resolvesRunId === ticket.latestRunId
						: run.resolvesRunId === null &&
							run.projectId === entry.projectId &&
							run.repository === entry.repository &&
							run.taskId === ticket.taskId &&
							run.startedAt.getTime() >= openedAt,
				)
				.reduce<WipResolveProblemAttemptRow | undefined>(
					(best, run) =>
						!best ||
						run.startedAt.getTime() > best.startedAt.getTime() ||
						(run.startedAt.getTime() === best.startedAt.getTime() && run.id > best.id)
							? run
							: best,
					undefined,
				);
			if (newest) return { ...ticket, resolveProblem: attemptFromRun(newest) };
			const dispatch = queued.get(holderDedupKey(entry, ticket));
			return dispatch
				? {
						...ticket,
						resolveProblem: { state: 'queued' as const, at: dispatch.createdAt.toISOString() },
					}
				: ticket;
		}),
	}));
}
