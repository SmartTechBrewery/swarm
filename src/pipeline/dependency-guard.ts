/**
 * Provider-agnostic dependency gate for the pipeline (issues #330, #889).
 *
 * Given a {@link PMProvider} and a work item, returns the still-open prerequisites
 * that should defer the item's run of a gated phase — Implementation since issue
 * #330, Planning since issue #889 — so a phase never starts while a task it
 * depends on is unfinished (the out-of-order build that produced the
 * PR #326 ⁄ #327 conflict, and the plan written against a tree missing its
 * prerequisite's implementation). It speaks only the PMProvider interface (no GitHub
 * specifics, ai/RULES.md §2), so it works for any provider and no-ops for one
 * that can't model dependencies (`supportsDependencies === false`) — there the
 * human-readable split comment remains the guard.
 *
 * **Only a recorded relationship gates** (issue #643). `listBlockers` reports two
 * kinds of blocker and this gate does not treat them alike: a native `blocked by`
 * relationship defers the run, a prerequisite found only in the item's prose is
 * surfaced for a human and the run proceeds. `src/pm/dependencies.ts`'s module
 * comment holds the false-positive history that decided that; the split itself is
 * `partitionBlockersBySource` there, so both halves of the rule live next to each
 * other rather than as a `source` comparison here.
 *
 * **And a cycle never gates** (issue #639). Whatever survives that split is then
 * checked against the item's own outgoing edges (`listDependents`): a blocker the
 * item *natively blocks* cannot close until the gated item lands, so gating on it
 * could only exhaust the wait budget and settle the run failed. That is the
 * structural backstop, which is why it lives here — on the shared gate, applying to
 * every provider — rather than in whichever adapter or parser produced the blocker.
 */

import { logger } from '@/lib/logger.js';
import {
	blockedRunMessage,
	openBlockers,
	partitionBlockersBySource,
	partitionCyclicBlockers,
	proseAdvisoryCommentBody,
	proseAdvisoryMarker,
} from '@/pm/dependencies.js';
import type { PMProvider, WorkItem, WorkItemBlocker, WorkItemDependent } from '@/pm/types.js';

/**
 * Thrown by a phase that must not run yet because its work item is blocked by an
 * unfinished prerequisite. The worker (`handlePhaseFailure`) treats it specially:
 * a bounded, token-free deferral that re-checks on a slow cadence (never the
 * small rate-limit budget) and only settles failed — posting this message on the
 * board — once the wait budget is exhausted. Its `message` is the human-readable
 * "must be done first" summary.
 */
export class DependencyBlockedError extends Error {
	readonly workItem: WorkItem;
	readonly blockers: WorkItemBlocker[];

	constructor(workItem: WorkItem, blockers: WorkItemBlocker[]) {
		super(blockedRunMessage(blockers));
		this.name = 'DependencyBlockedError';
		this.workItem = workItem;
		this.blockers = blockers;
	}
}

/**
 * Report a prose-only prerequisite without gating on it (issue #643): log it, and
 * post the notice on the item itself — the place an operator looks to find out why
 * an item is or is not proceeding — so an unrecorded dependency prompts somebody
 * to record it natively instead of silently disappearing.
 *
 * Idempotent on {@link proseAdvisoryMarker}, which is keyed on the reference set,
 * so the five-minute dependency re-check of a *natively* blocked item does not
 * re-post the same notice every cycle while a later, different unrecorded
 * prerequisite still gets its own.
 *
 * Best-effort: every failure here is logged and swallowed. This is a notice about
 * something that is deliberately not gating, so failing the gated run
 * over a board write would be strictly worse than the missed comment — the log
 * line still carries the same information.
 */
async function surfaceProseAdvisory(
	pm: PMProvider,
	workItem: WorkItem,
	advisory: readonly WorkItemBlocker[],
): Promise<void> {
	logger.warn('Dependency gate: prose-only prerequisite surfaced, not gating', {
		workItemId: workItem.id,
		blockers: advisory.map((b) => b.reference),
		action: 'record it as a native blocked-by relationship if it really is a prerequisite',
	});
	const marker = proseAdvisoryMarker(advisory);
	try {
		if (await pm.findComment(workItem.id, marker)) return;
		await pm.addComment(workItem.id, proseAdvisoryCommentBody(advisory));
	} catch (err) {
		logger.warn('Dependency gate: could not post the prose-prerequisite notice', {
			workItemId: workItem.id,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/**
 * Drop any blocker the item itself natively blocks (issue #639) — a cycle that
 * could never resolve. Each suppression is logged with the blocker's reference and
 * its {@link WorkItemBlocker.source} (issue #638's vocabulary), because a
 * suppressed gate must be visible: it is the difference between "nothing was
 * blocking this" and "something was, and it was impossible".
 *
 * The reverse read is best-effort in the *conservative* direction, unlike the
 * blocker read above: a failure means the cycle check could not run, not that
 * there is no cycle, so the blockers are returned unchanged and the existing
 * five-minute re-check tries again. Ungating on a failed read would turn a
 * transient board error into an out-of-order build — the failure issue #330 exists
 * to prevent — which is strictly worse than the deadlock this guards against,
 * since that one at least terminates.
 */
async function withoutCyclicBlockers(
	pm: PMProvider,
	workItemId: string,
	gating: WorkItemBlocker[],
): Promise<WorkItemBlocker[]> {
	let dependents: WorkItemDependent[];
	try {
		dependents = await pm.listDependents(workItemId);
	} catch (err) {
		logger.warn('Dependency gate: could not read dependents; keeping the blockers as they are', {
			workItemId,
			error: err instanceof Error ? err.message : String(err),
		});
		return gating;
	}
	const partitioned = partitionCyclicBlockers(gating, dependents);
	for (const blocker of partitioned.suppressed) {
		logger.warn(
			'Dependency gate: blocker is itself natively blocked by this item; gating on it could never resolve',
			{
				workItemId,
				reference: blocker.reference,
				source: blocker.source,
			},
		);
	}
	return partitioned.gating;
}

/**
 * A blocker a dispatch's previous attempt deferred on, as the job payload carries it
 * (`SwarmJob.dependencyBlockers`, issue #1087) — a reference and a link, no state.
 */
export interface HeldDependencyBlocker {
	reference: string;
	url: string;
}

/**
 * A {@link HeldDependencyBlocker} as a gating blocker, for a re-check that could not
 * read the real ones (issue #1508). It was a recorded relationship when the previous
 * attempt deferred on it, and nothing has read it since, so it is still treated as
 * an open one; its title says why no fresher detail is shown.
 */
function toHeldBlocker(held: HeldDependencyBlocker): WorkItemBlocker {
	return {
		reference: held.reference,
		url: held.url,
		title: 'could not be re-read; still treated as open',
		open: true,
		source: 'dependency',
	};
}

/**
 * The still-open prerequisites that **gate** `workItem`, or `[]` when nothing
 * does. Prose-only prerequisites are surfaced (logged and posted on the item) as a
 * side effect and deliberately left out of the returned list, so a caller cannot
 * gate on one by forgetting to filter — see the module comment. A blocker this item
 * natively blocks is dropped too, for the reason {@link withoutCyclicBlockers}
 * gives.
 *
 * Best-effort by design: if the provider can't model dependencies, or the blocker
 * lookup fails transiently, this returns `[]` (proceed) rather than gating — a
 * spurious network error must not wedge every gated run. The native
 * relationship plus the human-readable comment are the durable guards; this is
 * the automated convenience on top.
 *
 * **Except for a dispatch already known to be blocked** (issue #1508). `heldOn` is
 * what the dispatch's previous attempt deferred on — the job payload's
 * `dependencyBlockers`, recorded by that deferral. When a re-check of such a
 * dispatch cannot read the blockers, nothing has shown that those prerequisites
 * closed, so the run stays held on them instead of proceeding: one failed read
 * after fifteen deferrals let a split proceed on a card whose four blockers were
 * all still open. Only a *successful* read that finds none open releases it. A
 * first check (no `heldOn`) keeps the fail-open rule above.
 *
 * **A provider that declares `supportsDependencies: false` gates on nothing, and
 * that is unchanged by issue #643.** The capability check below short-circuits
 * before `listBlockers` is ever called, so such a provider (Trello today) never
 * produced a gate from prose either: its blockers would have to be synthesised
 * from GitHub issue numbers whose state only an SCM provider can resolve, which
 * the provider refuses to do (`src/integrations/pm/trello/provider.ts`). There the
 * guard is, as before, the human-readable prose Planning writes into each split
 * child — no automated gate is lost here, because there was none to lose.
 */
export async function findGatingBlockers(
	pm: PMProvider,
	workItem: WorkItem,
	heldOn: readonly HeldDependencyBlocker[] = [],
): Promise<WorkItemBlocker[]> {
	if (!pm.supportsDependencies) return [];
	let classified: ClassifiedBlockers;
	try {
		classified = await classifyOpenBlockers(pm, workItem.id);
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		if (heldOn.length > 0) {
			logger.warn(
				'Dependency gate: could not read blockers; staying held on the ones the previous attempt deferred on',
				{ workItemId: workItem.id, blockers: heldOn.map((b) => b.reference), error },
			);
			return heldOn.map(toHeldBlocker);
		}
		logger.warn('Dependency gate: could not read blockers; proceeding without gating', {
			workItemId: workItem.id,
			error,
		});
		return [];
	}
	if (classified.advisory.length > 0) await surfaceProseAdvisory(pm, workItem, classified.advisory);
	return classified.gating;
}

/** A work item's still-open blockers, split the way the gate treats them. */
export interface ClassifiedBlockers {
	/** The open blockers that defer a gated run — what {@link findGatingBlockers} returns. */
	gating: WorkItemBlocker[];
	/** Open prose-only prerequisites, surfaced for a human and never gating. */
	advisory: WorkItemBlocker[];
}

/**
 * The gate's own classification of `workItemId`'s blockers, **with no side
 * effect**: the open ones split by source, minus any the item natively blocks.
 * {@link findGatingBlockers} is this plus the prose notice and its fail-open
 * swallow; a read-only caller (the operator consistency check, issue #1344) uses it
 * directly so "would the gate still defer this?" has exactly one answer.
 *
 * The caller owns the `supportsDependencies` check, and a failed blocker read
 * **throws** — only the gate decides that a failure means "proceed". The reverse
 * read behind the cycle check stays conservative ({@link withoutCyclicBlockers}),
 * and is paid only when something would otherwise gate.
 */
export async function classifyOpenBlockers(
	pm: PMProvider,
	workItemId: string,
): Promise<ClassifiedBlockers> {
	const { gating, advisory } = partitionBlockersBySource(
		openBlockers(await pm.listBlockers(workItemId)),
	);
	if (gating.length === 0) return { gating, advisory };
	return { gating: await withoutCyclicBlockers(pm, workItemId, gating), advisory };
}

/**
 * Gate a phase on its work item's unfinished prerequisites: throw
 * {@link DependencyBlockedError} when {@link findGatingBlockers} finds any, and
 * return so the phase proceeds when it does not.
 *
 * Both gated phases call this as their **first** real statement — before the board
 * status report, the worktree, credentials, and the agent. That placement is what
 * makes the deferral token-free, and it is a property each call site owes rather
 * than one this function can enforce.
 *
 * Issue #330 gated Implementation; issue #889 gated Planning the same way, because
 * planning against a tree that does not yet contain the prerequisite's
 * implementation publishes a plan that is stale from the moment it is written —
 * the same out-of-order-work failure, one phase earlier. The pairing lives here
 * rather than being copied per phase so the two can never drift.
 *
 * `heldOn` is what the dispatch's previous attempt deferred on, if it did — see
 * {@link findGatingBlockers} for why a failed re-check then keeps the run held.
 */
export async function assertDependenciesSatisfied(
	pm: PMProvider,
	workItem: WorkItem,
	heldOn?: readonly HeldDependencyBlocker[],
): Promise<void> {
	const gatingBlockers = await findGatingBlockers(pm, workItem, heldOn);
	if (gatingBlockers.length > 0) {
		throw new DependencyBlockedError(workItem, gatingBlockers);
	}
}
