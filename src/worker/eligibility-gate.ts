/**
 * The **federated dispatch gate** (#130 Phase 3) — the scheduler half of
 * ADR-001's routing rules, wired into `processJob` *before* any worktree is
 * provisioned or any agent CLI is invoked (`./consumer.ts`).
 *
 * It answers one question per dispatch: *which* enrolled worker, on *which*
 * configured model target, may take this phase — or, when none may, the single
 * structured reason a human can act on. It composes the three pieces the earlier
 * phases built and adds only the scheduling policy:
 *
 * 1. **Candidates** — `listProjectDispatchCandidates` (#337, `src/identity/worker-enrollment-service.ts`)
 *    returns the project's enrolled workers with their enrollment and resolved
 *    availability, in the project's **configured worker order** (issue #750 — the
 *    order a project administrator arranged, which on a project nobody reordered is
 *    the enrollment-creation order it always was). The gate reads that order as a
 *    *preference between* otherwise-eligible workers and nothing more: an
 *    ineligible one is still skipped for the next eligible one, however early it
 *    sits.
 * 2. **Affinity** — `resolveAssignedUser` (#130 Phase 1, `src/identity/assignee-resolver.ts`)
 *    maps the item's first linked assignee to a SWARM user; the permitted set is
 *    then *only* that user's workers. There is **no cross-user fallback**: an
 *    assigned item waits for its assignee's worker rather than running on
 *    someone else's (assignment is execution affinity, not a grant of access).
 *    An item with no assignees — or whose assignees are not linked to any SWARM
 *    user — takes the unassigned path (ADR-001 open question 5), so an unlinked
 *    handle never wedges a project. Affinity applies **per phase**
 *    ({@link AFFINITY_GATED_PHASES}): to `implementation` but, by default, not to
 *    `planning`, which belongs to no particular machine (issue #469; see that
 *    constant for why the exemption outlived the reason it was introduced for). A
 *    project that sets `pipeline.requireAssignee` (issue #1165) gates `planning`
 *    too — and with that setting an unassigned or unlinked item never reaches this
 *    gate at all, because `processJob` skips it first.
 * 2b. **The preserved-checkout pin** (issue #567) — when the dispatch continues
 *    work left in a machine-local checkout (a Tier 2 checkpoint, a resumable
 *    session, a delivery sidecar), the permitted set is *only* the machine that
 *    holds it, recorded on the run as `recovery.preservedWorkerId`. It replaces
 *    affinity rather than composing with it, and its refusal
 *    (`preserved-worker-unavailable`) is the one wait with **no budget**: a
 *    continuation is never started over on another machine, because doing so
 *    silently discards the earlier attempt's work. Giving that work up is an
 *    operator action ("Reset & restart"), never a timer. The one bound is a pinned
 *    machine that **lost its transport under this run** (issue #1141): it may never
 *    come back, so the worker waits a fixed window for it and then fails the run
 *    with the pin, checkpoint and session kept, for the operator to "Retry now" or
 *    "Reset & restart" — still never a fall-back onto another machine. A
 *    continuation whose machine was never recorded is refused too
 *    (`preserved-worker-unknown`, issue #954) — on the ordinary bounded budget,
 *    since no machine coming online can supply a record nobody wrote.
 * 3. **Eligibility** — `evaluateWorkerEligibility` (#338 Phase 2) judges one
 *    worker against one target: active enrollment → sharing consent → draining
 *    (issue #919) → connection/health → free capacity → whether it holds a checkout
 *    of the repository (issues #714, #1056) → declared phase support (issue #467) → the enrollment's
 *    allowed phases (issue #509) → declared/allowed CLI → that CLI's login (issue
 *    #1500: a machine whose CLI reported it is logged out is given no more work on
 *    *that* CLI) → that CLI's own cool-down
 *    (issue #981: a machine whose CLI reported a usage limit is given no more work
 *    on *that* CLI until the recorded instant, and keeps taking work on its others).
 *
 * **Selection is target-priority-first, worker-order-second.** The gate walks
 * `agents.<phase>.targets` in configured order and, for each, takes an
 * eligible worker in the project's worker order. So a higher-priority Codex target
 * wins whenever *some* enrolled worker can run Codex, even if a Claude-only
 * worker is free for a lower-priority Claude target; and a lower-priority target
 * is chosen only when no worker can serve any higher-priority one. It never
 * silently falls back to `targets[0]` — a target no worker can run is skipped,
 * and exhausting the list yields a structured reason, not a blind dispatch.
 *
 * **Resolve problem is tier-first, then target-priority-first** (issue #1419). Its
 * agent's SWARM tools act with the selected worker's *owner*'s rights (the run-bound
 * credential is minted for that owner), so only a worker owned by a project
 * administrator of the dispatch's project, or by an installation administrator, may
 * take it (`admin-owned-worker-required` otherwise). Among those, the
 * installation-admin-owned workers are walked first — the whole target walk above,
 * run on that tier alone — and a busy one (connected and able to run the phase, every
 * slot taken) is *waited for* (`instance-admin-worker-busy`) rather than passed for a
 * free project-admin-owned worker. Only when no installation-admin-owned worker can
 * serve the run at all — none enrolled, or each refused for a reason a freed slot
 * would not fix — does the walk move to the project-admin tier. Target priority, the
 * configured order or rotation, the pass-over preference and the pool all still
 * apply, *within* the tier being walked. No other phase reads the owner's privilege.
 *
 * **A project can trade that fixed order for a rotation** (`pipeline.shuffleWorkers`,
 * issue #1416, {@link DispatchGateInput.shuffleWorkers}). The roster is then walked
 * least recently dispatched first (`./worker-rotation.ts`) instead of in the
 * configured order, so a chain of tasks that block one another spreads over the
 * project's machines rather than draining the first one. The reordering happens
 * once, before anything below, and every rule after it is unchanged: it decides
 * which eligible worker is *preferred*, never which is eligible.
 *
 * **Which of several eligible workers it takes is a pool decision** (issue #533).
 * "First in the deterministic order" is the right answer only when this dispatch is
 * the only one in play; with the consumer processing dispatches concurrently it can
 * spend a scarce capability another runnable phase uniquely needs. So when the
 * caller supplies the project's other runnable dispatches
 * ({@link DispatchGateOptions.loadPoolDemands}), the chosen target's eligible
 * workers are matched against the whole runnable set
 * (`./pool-scheduling.ts`) and this dispatch takes its share of that matching. The
 * pool only *reorders the preference* — it never withholds work, never overrides
 * target priority, and falls back to the first eligible worker whenever the matching
 * has no slot for this dispatch, so nothing it does can defer a phase that could
 * otherwise have run.
 *
 * **A machine that could not obtain this run's commit is passed over** (issue
 * #1018), on the same "prefer, never withhold" terms as the pool: a phase whose
 * checkout must be detached at a specific commit can only start where that commit
 * is, and the deterministic walk above sent every retry straight back to the one
 * clone that did not have it. The list of such machines lives on the run
 * (`runs.recovery.commitUnavailableWorkerIds`) and is applied to each target's
 * *eligible* set only while it leaves somebody, so it changes no refusal and cannot
 * wedge a dispatch — see {@link preferWorkersNotPassedOver}. A machine whose
 * transport was lost under this run (issue #1075,
 * `runs.recovery.transportLostWorkerIds`) is passed over on exactly the same terms,
 * so its automatic retry starts somewhere more stable when somewhere else can take it.
 *
 * **Every dispatch is gated, including retries and later phases**, because the
 * gate sits on the common dispatch path: consent revoked, an enrollment
 * suspended, health lost, or a capability removed between two attempts blocks
 * the *next* dispatch. It never touches a run already in flight — the gate runs
 * only before a phase starts, so teardown of a running agent is out of scope
 * (`isRoutable`, `src/identity/worker-enrollment.ts`).
 *
 * **MVP scope.** With no enrollments for a project the gate reports
 * `unfederated` and the local worker runs the phase exactly as before — there is
 * no other user's machine involved, so there is nothing to consent to. Federated
 * routing therefore switches on the moment a project enrolls its first worker.
 * `consumer.ts` turns a selected result into an authenticated, fenced,
 * atomic-capacity claim before it may create a run or enter a phase.
 *
 * Provider-neutral by construction (ai/RULES.md §2): the gate speaks
 * `WorkItemAssignee` + `SwarmUser` + worker/enrollment domain types, and reads
 * only `PMProvider.type`/`supportsAssignees` from the provider.
 */

import type { AgentTarget } from '../config/schema.js';
import type { AgentCli } from '../harness/agent-cli.js';
import { CLAUDE_AUTH_RECOVERY } from '../harness/agent-failure.js';
import { resolveAssignedUser } from '../identity/assignee-resolver.js';
import {
	evaluateWorkerEligibility,
	type IneligibilityReason,
	resolveTargetCli,
	type WorkerAvailability,
} from '../identity/worker-eligibility.js';
import {
	listProjectDispatchCandidates,
	type WorkerDispatchCandidate,
} from '../identity/worker-enrollment-service.js';
import type { PMProvider, WorkItem } from '../pm/types.js';
import type { TriggerPhase } from '../triggers/types.js';
import { type PoolDemand, selectPooledWorker } from './pool-scheduling.js';
import { orderForRotation } from './worker-rotation.js';

/**
 * Why a *dispatch* was refused — Phase 2's per-worker vocabulary plus the two
 * verdicts only a scheduler can reach:
 *
 * - `assignee-worker-unavailable` — the assignee's workers as a set cannot take
 *   the work right now (none enrolled here, or all of them busy/disconnected).
 * - `preserved-worker-unavailable` — this is a continuation and the one machine
 *   holding its preserved checkout cannot take it (issue #567). Named separately
 *   from "no capable worker" on purpose: every other worker in the project may be
 *   idle and eligible and it changes nothing, because the state is not there.
 * - `preserved-worker-unknown` — this is a continuation and SWARM holds no record
 *   of *which* machine its checkout is on (issue #954). Distinct from the reason
 *   above in the only way that matters: there, the machine is known and merely
 *   unavailable, so waiting works; here, nothing can name it, so waiting cannot.
 * - `admin-owned-worker-required` — a Resolve problem dispatch, and no permitted
 *   worker is owned by a project administrator of this project or an installation
 *   administrator (issue #1419).
 * - `instance-admin-worker-busy` — a Resolve problem dispatch whose
 *   installation-admin-owned worker could take it but has no free slot, so it waits
 *   for that worker rather than going to a project administrator's (issue #1419).
 *
 * Structural reasons stay per-worker so the message names the thing an operator
 * must fix.
 *
 * Only an affinity-gated phase can reach `assignee-worker-unavailable`
 * ({@link AFFINITY_GATED_PHASES}, issue #469): `planning` never narrows to one
 * user's machines, so it can never be refused for their unavailability — unless
 * the project sets `pipeline.requireAssignee` ({@link DispatchGateInput.requireAssignee}).
 */
export type DispatchIneligibilityReason =
	| IneligibilityReason
	| 'assignee-worker-unavailable'
	| 'preserved-worker-unavailable'
	| 'preserved-worker-unknown'
	| 'admin-owned-worker-required'
	| 'instance-admin-worker-busy';

/** The worker + target a gated dispatch resolved to. */
export interface DispatchSelection {
	workerId: string;
	/** The worker's human-facing label, for logs and messages (never a path or secret). */
	workerName: string;
	/** The SWARM user who operates the worker — the assignee, when affinity applied. */
	ownerUserId: string;
	/** The SWARM user the item is assigned to, when an assignee resolved to one. */
	assignedUserId?: string;
	/** The selected target — its CLI/model/reasoning drive the run. */
	target: AgentTarget;
	/** The target's index in the phase's priority list (0 = the preferred target). */
	targetIndex: number;
	/** The CLI the selected target actually runs on (its own, or the phase's coded default). */
	cli: AgentCli;
	/** CLIs of the higher-priority targets no eligible worker could serve. */
	skippedClis: AgentCli[];
	/**
	 * True when this worker was the *only* candidate because it holds the run's
	 * preserved checkout (issue #567). Carried onto the selection so the fenced bind
	 * that follows reports a lost claim as the same "waiting for that machine"
	 * verdict the gate would have — otherwise a race between selection and claim
	 * would downgrade the wait to a generic one and re-open the door to the phase
	 * being started over somewhere else.
	 */
	pinnedToPreservedWorker?: boolean;
}

/**
 * The gate's verdict: the project isn't federated (run locally, as before), a
 * worker+target was selected, or nothing may run and here is why.
 */
export type GateDecision =
	| { status: 'unfederated' }
	| { status: 'selected'; selection: DispatchSelection }
	| { status: 'ineligible'; reason: DispatchIneligibilityReason; message: string };

/**
 * Thrown by the worker when the gate refuses a dispatch. Handled like
 * `DependencyBlockedError` (`src/pipeline/dependency-guard.ts`): a
 * **token-free** bounded deferral that re-checks on a slow cadence — no
 * worktree, no agent, no model spend — and only settles `failed` (posting this
 * message on the item) once the wait budget is exhausted, so work is never
 * silently dropped. Its `message` is the human-readable, actionable reason.
 */
export class WorkerIneligibleError extends Error {
	readonly reason: DispatchIneligibilityReason;
	/**
	 * Set on a `preserved-worker-unavailable` refusal whose pinned machine **lost its
	 * transport under the attempt this dispatch re-attempts** (issue #1141): the
	 * machine's display label (or id), and the instant the wait for it ends. Its
	 * presence is what bounds that wait: the worker gives up once `waitEndsAt` has
	 * passed and hands the run to the operator, where a pinned machine that is merely
	 * busy keeps #567's unbounded wait.
	 */
	readonly lostTransport?: { worker: string; waitEndsAt: Date };

	constructor(
		reason: DispatchIneligibilityReason,
		message: string,
		options?: { lostTransport?: { worker: string; waitEndsAt: Date } },
	) {
		super(message);
		this.name = 'WorkerIneligibleError';
		this.reason = reason;
		this.lostTransport = options?.lostTransport;
	}
}

/**
 * One runnable dispatch as the pool scheduler sees it (issue #533) — the durable
 * dispatch plus what it would need to run. The gate turns each into the set of
 * workers that could serve it, so it can tell a phase only one worker can run from
 * one that has alternatives.
 *
 * A contender's demand is deliberately computed **without** assignee affinity: the
 * board item an affinity-gated dispatch would narrow by is not on its dispatch row,
 * and reconstructing it would mean a board read per waiting dispatch. Skipping it
 * yields a *superset* of the workers that contender can really use, which can only
 * make it look less constrained than it is — so the gate errs towards keeping its
 * own first-eligible pick rather than towards diverting for contention that isn't
 * real.
 */
export interface RunnableDispatchDemand {
	dispatchId: string;
	phase: TriggerPhase;
	/** The dispatch's candidate targets in priority order (`resolveTargetPolicy`). */
	targets: AgentTarget[];
	/** Its phase's coded default CLI, for a target that names none. */
	phaseDefaultCli: AgentCli;
	/**
	 * The repository the contender belongs to (issue #714), or `undefined` when its
	 * stored payload names none — which means *the project's default entry*, and the
	 * project this gate scoped may not be that entry. So an unnamed repository skips
	 * the repository check rather than being guessed at
	 * ({@link repositoryForDemand}) — a third approximation in the same widening
	 * direction as the affinity one above and the `implementationUnplanned` one
	 * recorded in `./pool-demand.ts`.
	 */
	repository: string | undefined;
}

/** Everything the gate judges for one dispatch. */
export interface DispatchGateInput {
	projectId: string;
	/**
	 * **The task's** repository — the scoped project's own `repo` (issue #684 pins it
	 * to the job's repository), never the project's default entry. Judged against each
	 * candidate's declared checkout (issue #714), so a machine holding a different
	 * repository is *skipped here* instead of being selected, claimed, and then
	 * refusing the assignment terminally on arrival (issue #688).
	 */
	repository: string;
	/**
	 * The durable dispatch being gated, when there is one. Required for pool
	 * scheduling — it is how this dispatch recognizes its own share of the matching
	 * (issue #533) — and absent only for callers with no dispatch row, which keep the
	 * plain first-eligible pick.
	 */
	dispatchId?: string;
	/** The phase's candidate targets in priority order (never empty — see `resolveTargetPolicy`). */
	targets: AgentTarget[];
	/** The phase's coded default CLI, for a target that names none. */
	phaseDefaultCli: AgentCli;
	/**
	 * The phase being dispatched. Read three times: matched against each candidate's
	 * declared `supportedPhases` (issue #467) so a worker whose daemon cannot run this
	 * phase is never selected for it, against each enrollment's `allowedPhases` (issue
	 * #509) so an owner's per-project selection is honored, and against
	 * {@link AFFINITY_GATED_PHASES} (issue #469, widened by {@link requireAssignee})
	 * to decide whether assignee affinity applies at all.
	 */
	phase: TriggerPhase;
	/**
	 * The work item being dispatched, when the phase has one. PR-driven phases
	 * (review / respond-*) carry no item, so they take the unassigned path — as does
	 * `planning`, which carries one but is not affinity-gated
	 * ({@link AFFINITY_GATED_PHASES}) unless {@link requireAssignee} is set.
	 */
	workItem?: Pick<WorkItem, 'assignees'>;
	/**
	 * The project's `pipeline.requireAssignee` (issue #1165). Set, it widens the
	 * affinity-gated phases to include `planning`; absent means `false`.
	 */
	requireAssignee?: boolean;
	/**
	 * The project's `pipeline.shuffleWorkers` (issue #1416). Set, the roster is
	 * walked least recently dispatched first instead of in the configured worker
	 * order — a preference between eligible workers only; absent means `false`.
	 */
	shuffleWorkers?: boolean;
	/** The project's PM provider — only its `type`/`supportsAssignees` are read. */
	pm?: Pick<PMProvider, 'type' | 'supportsAssignees'>;
	/**
	 * The machine holding this run's preserved checkout, when this dispatch is a
	 * continuation of it (issue #567) — resolved by the caller from
	 * `runs.recovery.preservedWorkerId`. Set, it is the **hardest** narrowing the
	 * gate applies: the candidate set becomes that one worker, and every other
	 * eligible machine in the project is irrelevant, because a checkpoint, a
	 * resumable session, and a delivery sidecar are all machine-local and a
	 * continuation that runs anywhere else silently redoes the work.
	 *
	 * `name` is the worker's display label for the refusal message, resolved by the
	 * caller because a pinned machine may not even be an enrolled candidate here
	 * (unenrolled since, or never enrolled in this project); the id is the fallback.
	 *
	 * `lostTransportWaitEndsAt` is set when that machine **lost its transport under
	 * the attempt this dispatch re-attempts** (issue #1141): the caller bounds that
	 * wait, and this is the instant it stops waiting, so the refusal can say the
	 * machine lost its connection and when SWARM gives up on it. Absent, the wait is
	 * #567's unbounded one.
	 */
	preservedWorker?: { id: string; name?: string; lostTransportWaitEndsAt?: Date };
	/**
	 * This dispatch continues a preserved checkout and the run records **no**
	 * machine for it (issue #954) — the case {@link preservedWorker} cannot
	 * express, since "nothing to pin" and "a checkout whose machine nobody
	 * recorded" both read as an absent pin at the call site.
	 *
	 * The gate refuses it (`preserved-worker-unknown`) instead of routing it
	 * unpinned, because a continuation that runs anywhere but the machine holding
	 * its state silently redoes the work. It is decided *here* rather than by the
	 * caller for one reason: an **unfederated** project has no other machine to
	 * mis-route to, and only the roster read below knows that — which is why this
	 * is checked after the `unfederated` verdict and not before it.
	 */
	preservedWorkerUnknown?: boolean;
	/**
	 * Machines this run should start somewhere other than, read by the caller from
	 * the run's recovery record: those that already failed to obtain the commit its
	 * checkout has to be detached at (issue #1018,
	 * `runs.recovery.commitUnavailableWorkerIds`), and those whose transport was lost
	 * while running it (issue #1075, `runs.recovery.transportLostWorkerIds`).
	 *
	 * The **softest** narrowing the gate applies, and deliberately so. It is applied
	 * per target, to the workers that cleared every other check, and only while it
	 * leaves at least one of them: a listed machine is passed over when somebody else
	 * can run the phase, and re-admitted the moment it is the only one who can.
	 * Anything stricter would turn "one clone is behind" (or "one machine dropped off
	 * the network once") into a run that waits for a machine that may never come, and
	 * would let a commit *no* worker can fetch walk the roster indefinitely instead of
	 * spending the ordinary retry budget.
	 *
	 * It therefore changes no refusal reason and no message — a dispatch that finds
	 * nothing eligible reports exactly what it would have reported without this list.
	 */
	passedOverWorkerIds?: readonly string[];
}

/** Per-call tuning for {@link evaluateDispatchEligibility}. */
export interface DispatchGateOptions {
	/**
	 * The **transport-connectivity** predicate (issue #407, phase 4). When the
	 * control plane dispatches over the worker transport, a worker is reachable
	 * only if it holds a live `/worker/stream` socket on *this* router process
	 * (`src/router/worker-connections.ts` `isWorkerConnected`) — a distinct fact
	 * from the DB `worker_sessions` lease liveness the availability snapshot
	 * already carries (a lease can read live while the socket is on another router
	 * or already gone). When supplied, a candidate counts as `connected` only if it
	 * is *both* DB-live and socket-connected here, so a DB-live-but-not-connected
	 * worker is never selected — it reports `worker-unavailable` and the durable
	 * dispatch stays pending, exactly as an offline worker does. Omitted for the
	 * in-process path, which reads connectivity from the lease alone (unchanged).
	 */
	isWorkerConnected?: (workerId: string) => boolean;
	/**
	 * The project's runnable dispatches — this one included — in scheduling order
	 * (issue #533). Supplied as a **lazy loader** rather than a value because it costs
	 * a query: the gate calls it only once it has found more than one eligible worker
	 * for the chosen target, which is the only situation in which the answer can
	 * change anything. Omitted (or resolving to `undefined`, which is how a caller
	 * reports a failed read) keeps the plain first-eligible pick — a pool read that
	 * fails must never block a dispatch that is otherwise ready to run.
	 */
	loadPoolDemands?: () => Promise<RunnableDispatchDemand[] | undefined>;
}

/**
 * The phases assignee affinity applies to (issue #469).
 *
 * Affinity has always covered only the phases that carry a `WorkItem` — the two
 * board-driven ones — since the PR-driven phases have no assignee to read
 * (`src/triggers/types.ts`). This narrows that set by one more: **`planning` is a
 * central phase and is not affinity-gated.**
 *
 * The original reason was that affinity and phase capability composed badly for
 * `planning` specifically. Affinity is a hard rule with no cross-user fallback,
 * while the ability to run `planning` was deliberately *not* distributed — a DB-free
 * remote worker refused it. An item assigned to a user whose only machine was such a
 * worker was therefore never plannable at all: the permitted set held one worker
 * that refuses the phase, and the dispatch deferred to a terminal failure while a
 * capable worker sat idle. Two individually correct rules produced work that could
 * never run.
 *
 * **That premise is gone (issue #536): every worker can now run `planning`, and the
 * exemption is deliberately kept anyway** — on the reason that outlived it, stated
 * in the paragraph below rather than inherited from the bug. Planning produces no
 * branch, no worktree-bound artifact and no PR: nothing about it belongs on a
 * particular person's machine, so gating it on affinity would only make a plan wait
 * for one worker while any other could produce the same comment and board writes.
 * Revisiting that is a routing decision of its own. (A pre-#536 daemon still
 * declares a narrower repertoire, so the composition the bug describes remains
 * reachable through version skew — which is why the exemption's *effect* is still
 * load-bearing and not merely historical.)
 *
 * `implementation` keeps affinity, and the rationale still holds there: it writes
 * source in a worktree on the operator's own machine under their own token, so
 * *whose* machine runs it is the point.
 *
 * The #469 exemption stays the **default**. A project whose developers each own
 * their workers across many repositories can opt `planning` into affinity with
 * `pipeline.requireAssignee` (issue #1165,
 * {@link ASSIGNEE_REQUIRED_AFFINITY_GATED_PHASES}) — the "routing decision of its
 * own" anticipated above, made per project rather than globally.
 */
const AFFINITY_GATED_PHASES: ReadonlySet<TriggerPhase> = new Set<TriggerPhase>(['implementation']);

/** The affinity-gated phases when the project sets `pipeline.requireAssignee` (issue #1165). */
const ASSIGNEE_REQUIRED_AFFINITY_GATED_PHASES: ReadonlySet<TriggerPhase> = new Set<TriggerPhase>([
	'implementation',
	'planning',
]);

/**
 * Whether a phase routes to its assignee's own workers (see
 * {@link AFFINITY_GATED_PHASES}). `requireAssignee` is the project's
 * `pipeline.requireAssignee`, which adds `planning` to the set.
 */
export function isAffinityGatedPhase(phase: TriggerPhase, requireAssignee = false): boolean {
	return (requireAssignee ? ASSIGNEE_REQUIRED_AFFINITY_GATED_PHASES : AFFINITY_GATED_PHASES).has(
		phase,
	);
}

/**
 * How informative each ineligibility reason is when several candidates failed
 * for different reasons — highest first. `worker-unavailable` wins because it is
 * the *best* news available: some worker cleared every structural check and is
 * merely busy or offline, so waiting is genuinely all that's needed. Below it,
 * the closer a worker came to eligible, the more actionable its reason.
 */
const REASON_PRIORITY: readonly IneligibilityReason[] = [
	'worker-unavailable',
	// Directly below `worker-unavailable` and above every structural reason (issue
	// #981), by the same "closer to eligible wins" rule: the predicate judges a
	// cool-down *after* the CLI check, so a candidate reporting it cleared every other
	// condition and came nearer to eligible than any of them. `worker-unavailable`
	// stays pinned on top because it remains the best news available — a machine that
	// is merely busy will free up without any allowance having to refill.
	'cli-rate-limited',
	// Directly below `cli-rate-limited` (issue #1500), even though the predicate judges
	// it first: a cool-down ends by itself at a known instant, which is better news
	// than a login only a human on that host restores. Above every structural reason
	// because a logged-out candidate still cleared every one of them.
	'cli-logged-out',
	'missing-cli-capability',
	// The two phase reasons sit below `missing-cli-capability` by the same "closer to
	// eligible wins" rule: the predicate checks both phase conditions *before* the
	// CLI, so a candidate that reported a missing CLI cleared them and came nearer to
	// eligible (issues #467, #509). Between the two, the enrollment's own choice is the
	// nearer miss — the machine can run the phase, its owner just hasn't offered it here.
	'phase-not-permitted',
	'missing-phase-capability',
	// Below both phase reasons by the same rule (issue #714): the predicate judges the
	// repository *before* either, so a candidate that reported a phase reason had
	// already cleared the repository check and came nearer to eligible.
	'repository-mismatch',
	// Draining sits immediately above `missing-consent` by the same rule (issue
	// #919): the predicate judges it right after consent, so a candidate reporting
	// any reason below came no further. The consequence is worth having — a project
	// with one drained machine and one merely-busy one still aggregates to
	// `worker-unavailable`, because the busy one really will free up.
	'worker-draining',
	'missing-consent',
	'missing-enrollment',
];

/** The most informative reason among those the candidates reported. */
function aggregateReason(reported: Set<IneligibilityReason>): IneligibilityReason {
	for (const reason of REASON_PRIORITY) {
		if (reported.has(reason)) return reason;
	}
	// Unreachable: a non-empty candidate set always reports at least one reason.
	return 'worker-unavailable';
}

/**
 * Which *kind of wait* each refusal puts a dispatch in (issue #607) — the split
 * {@link REASON_PRIORITY} already draws for message purposes, stated once so the
 * dispatch row can record it durably.
 *
 * `true` means the refusal is an **availability** wait: every structural check
 * passed and the machine is merely busy, offline, or (for the preserved-checkout
 * pin) the one machine that may continue this run. Time alone clears it. `false`
 * means the refusal names something only a human changes — an enrollment
 * approval, sharing consent, an allowed phase, a declared/allowed CLI — so no
 * machine coming online can make the verdict true.
 *
 * A `Record` over the whole union rather than a set of the availability reasons:
 * a reason added to {@link DispatchIneligibilityReason} then fails to compile
 * until it is classified here, instead of defaulting silently into one bucket.
 */
const AVAILABILITY_REFUSAL: Record<DispatchIneligibilityReason, boolean> = {
	'worker-unavailable': true,
	'assignee-worker-unavailable': true,
	'preserved-worker-unavailable': true,
	'missing-enrollment': false,
	'missing-consent': false,
	'missing-phase-capability': false,
	'phase-not-permitted': false,
	'missing-cli-capability': false,
	// Time alone clears it (issue #981) — the record carries the instant its limit is
	// expected back and lapses there by itself, so this is an availability wait in
	// exactly the sense this flag means, unlike `worker-draining`, which a human
	// reverses. Classifying it `true` is what lets `promoteAvailabilityWaitsForWorker`
	// (issue #610) wake the row when *another* machine connects — which, for an
	// aggregate "every permitted worker is cooling" refusal, is precisely the event
	// that can clear it. A wake that finds the records still live simply re-refuses,
	// token-free. Its dispatch wait reason is nonetheless its own,
	// `worker-rate-limited` rather than `worker-eligibility` (issue #988): the two
	// share a timing policy and answer an operator differently, and
	// `deferralWaitReason` keys that off this reason directly, ahead of this flag.
	'cli-rate-limited': true,
	// Availability-shaped (issue #1500): nothing about the pairing is structurally
	// wrong, and the record releases itself (on the worker's own login check, issue
	// #1501, or at its coded backstop for a CLI that cannot be checked), so the wait
	// ends without any SWARM change. `true` is also what lets that release
	// (`cli-login-restored`) or another machine connecting wake the row promptly
	// rather than on the next timed re-check. Its wait reason is its own,
	// `worker-cli-logged-out`, keyed off this reason ahead of the flag.
	'cli-logged-out': true,
	// A machine coming online cannot clear this (issue #714): a checkout is re-declared
	// only at handshake, and what ends the wait is a human pointing a worker at this
	// repository or enrolling one that already holds it. A machine that *does* hold it
	// but is offline never reaches here — the connection check runs earlier and reports
	// `worker-unavailable`, which is the availability wait it really is.
	'repository-mismatch': false,
	// A drain is reversed by a human and by nothing else (issue #919) — a machine
	// reconnecting does not undrain, so promoting such a row on its reconnect would
	// spend the dispatch's re-check budget faster while changing nothing. The next
	// timed re-check is what picks an undrain up.
	'worker-draining': false,
	// Classified opposite to its `preserved-worker-unavailable` sibling (issue #954),
	// and deliberately so: no machine coming online can supply a record nobody wrote,
	// so promoting this wait would only spend its budget faster. That is also what
	// keeps the budget *bounded* — the pin's own wait is unbounded because the machine
	// really will come back, while here there is nothing to wait for, so the ordinary
	// `workerEligibilityRecheckAttempt` allowance ends in an actionable terminal
	// failure rather than a permanent wait.
	'preserved-worker-unknown': false,
	// Both are verdicts over the set of workers (issue #1419), on the same reasoning
	// as `cli-rate-limited`: a machine enrolling, connecting or freeing a slot is
	// exactly the event that can clear them, so a reconnect should wake the row. A
	// role grant is picked up by the next timed re-check.
	'admin-owned-worker-required': true,
	'instance-admin-worker-busy': true,
};

/** Every reason the gate can refuse with — the domain of {@link isAvailabilityRefusal}. */
export const DISPATCH_INELIGIBILITY_REASONS = Object.keys(
	AVAILABILITY_REFUSAL,
) as readonly DispatchIneligibilityReason[];

/**
 * Whether a refusal is one that a machine becoming available can clear (issue
 * #607) — see {@link AVAILABILITY_REFUSAL} for the classification itself. The
 * deferral records the two kinds under different dispatch wait reasons, so an
 * operator (and, later, a wake-up policy) can tell "waiting for a machine" from
 * "waiting for a human". The preserved-checkout pin is availability-shaped here
 * too, but its deferral keeps recording the third reason it has had since issue
 * #567 (`preserved-worker`) — it is classified, not re-labelled.
 */
export function isAvailabilityRefusal(reason: DispatchIneligibilityReason): boolean {
	return AVAILABILITY_REFUSAL[reason];
}

/** Where the refusal message should point a human, per reason. */
function ineligibilityMessage(
	reason: DispatchIneligibilityReason,
	context: {
		projectId: string;
		assignee?: string;
		clis: AgentCli[];
		phase: TriggerPhase;
		repository: string;
		preservedWorker?: string;
		/**
		 * When the pinned machine lost its transport under this run (issue #1141), the
		 * instant the bounded wait for it ends. Absent for #567's unbounded wait.
		 */
		preservedWorkerLostTransportUntil?: Date;
		/**
		 * The soonest instant any refused candidate's cool-down lapses (issue #981) —
		 * collected during the target walk so the refusal can name when work resumes.
		 * Absent when no candidate reported `cli-rate-limited`.
		 */
		coolingUntil?: Date;
		/**
		 * Every `(worker, CLI)` pair a candidate was refused for as logged out (issue
		 * #1500), so the refusal names the machine and the CLI that need a login.
		 * Absent when no candidate reported `cli-logged-out`.
		 */
		loggedOut?: LoggedOutPair[];
		/**
		 * Resolve problem only (issue #1419): the installation-admin-owned worker the
		 * dispatch is waiting for, for `instance-admin-worker-busy`.
		 */
		waitingForWorker?: string;
		/**
		 * Resolve problem only (issue #1419): how many permitted workers were left out
		 * because their owner is below the floor, so a free member-owned machine does
		 * not make "no worker free" read as wrong.
		 */
		notConsideredCount?: number;
	},
): string {
	const message = ineligibilityMessageBody(reason, context);
	const skipped = context.notConsideredCount ?? 0;
	if (skipped === 0 || reason === 'admin-owned-worker-required') return message;
	return `${message} (${describeNotConsidered(skipped)} not considered for Resolve problem.)`;
}

/** "1 enrolled worker owned by another member was" / "N enrolled workers owned by other members were". */
function describeNotConsidered(count: number): string {
	return count === 1
		? '1 enrolled worker owned by another member was'
		: `${count} enrolled workers owned by other members were`;
}

function ineligibilityMessageBody(
	reason: DispatchIneligibilityReason,
	context: Parameters<typeof ineligibilityMessage>[1],
): string {
	const owner = context.assignee
		? `assignee '${context.assignee}'`
		: `project '${context.projectId}'`;
	switch (reason) {
		// Names the machine, states that the wait does not expire, and names the one
		// action that ends it. This text is the dispatch row's `lastError` — the run's
		// own `error` column is *not* written, because the gate refuses before a run row
		// for this attempt exists; the run-detail callout is what an operator reads
		// (`runs.getById`'s `preservedWorker`), and it is built from the recorded machine
		// rather than from this string.
		//
		// A machine that lost its transport under this run (issue #1141) is the one
		// variant with an ending: it may never come back, so the text says so and names
		// the instant SWARM stops waiting instead of promising a wait without end. It
		// does not claim the machine is still disconnected — the same refusal covers one
		// that has reconnected but is busy.
		case 'preserved-worker-unavailable':
			if (context.preservedWorkerLostTransportUntil) {
				return `This run continues work preserved on worker '${context.preservedWorker ?? 'unknown'}', so it can only run there. That machine lost its connection to SWARM while running this phase and is not available to take it yet. Waiting for it until ${context.preservedWorkerLostTransportUntil.toISOString()} — nothing is started over on another machine. If it is still not available by then, SWARM stops waiting and marks this run failed, keeping the preserved work. To give up the preserved work and restart this phase from scratch on any worker, use "Reset & restart".`;
			}
			return `This run continues work preserved on worker '${context.preservedWorker ?? 'unknown'}', so it can only run there. That machine is not currently available to take it. Waiting for it — this wait does not time out and nothing is started over on another machine. To give up the preserved work and restart this phase from scratch on any worker, use "Reset & restart".`;
		// Same shape as the case above — name the condition, say what it means, name the
		// one action — but the opposite ending (issue #954): the machine is not named,
		// because naming it is exactly what is missing, and the wait is bounded, because
		// no machine coming online can supply a record nobody wrote.
		case 'preserved-worker-unknown':
			return `This run continues work preserved in a checkout on one specific machine, but SWARM has no record of which machine holds this checkout. It cannot be routed there, and it is not started over on another machine — that would silently redo the work. Nothing a machine does clears this: the record was never written. To give up the preserved work and restart this phase from scratch on any worker, use "Reset & restart".`;
		case 'assignee-worker-unavailable':
			return `No eligible worker is free for ${owner} — an assigned item waits for its assignee's own worker and is never routed to another user's. Waiting for one to become available.`;
		case 'worker-unavailable':
			return `No enrolled worker for ${owner} is currently connected with free capacity. Waiting for one to become available.`;
		// Names the state, that no machine clears it, and the one command that ends it
		// — the drain was taken deliberately, so the message must not read as a fault.
		case 'worker-draining':
			return `No enrolled worker for ${owner} is in the pool — every one is draining: an operator took the machine out of the pool so it can be restarted, and a draining worker is given no new work. Nothing a machine does clears this; return one to the pool ('swarm workers undrain <worker-id>') and this work runs on the next re-check.`;
		case 'missing-consent':
			return `No enrolled worker for ${owner} has its owner's sharing consent for this project. A worker owner must grant sharing consent before SWARM may route work to it.`;
		case 'missing-enrollment':
			return `No worker for ${owner} has an active enrollment in this project. A project admin must approve the worker's enrollment before it can take work.`;
		case 'missing-cli-capability':
			return `No enrolled worker for ${owner} can run any configured model target for this phase (${context.clis.join(', ')}). Enroll a worker that declares and is allowed one of those CLIs, or configure a target this project's workers can run.`;
		// Phase-generic and deliberately not worded as a fault: a spent allowance is the
		// ordinary consequence of the machines having done work, and it needs no
		// operator action at all. Naming the expected reset is the whole point — it is
		// the difference between "something is wrong" and "this resumes at 14:20".
		case 'cli-rate-limited':
			return `No enrolled worker for ${owner} can run any configured model target for this phase (${context.clis.join(', ')}) right now — every machine that could has hit its usage limit on that CLI. Nothing needs to be fixed: each machine is expected back${context.coolingUntil ? ` by ${context.coolingUntil.toISOString()}` : ''}, and this work runs on the next re-check after that. Other CLIs on the same machines are unaffected.`;
		// Names every machine and CLI that needs a login (issue #1500), because the fix
		// is a human on that host: SWARM cannot log a CLI in. What ends the wait is stated
		// plainly — the login — and that nothing in SWARM has to be changed for the work
		// to resume, so the message reads as an instruction rather than a fault report.
		case 'cli-logged-out':
			return cliLoggedOutMessage(owner, context);
		// Phase-generic on purpose: this text is posted on the board item once the
		// recheck budget is spent, and a daemon may declare any subset — naming
		// `planning`/DB-free specifically would hand the operator a wrong diagnosis for
		// every other narrowed phase.
		case 'missing-phase-capability':
			return `No enrolled worker for ${owner} declared that it can run the '${context.phase}' phase. A worker declares which phases it can execute when it connects, and a remote worker running without a database declares a smaller set than a host worker does. Connect a worker that can run this phase — this work waits until one is available.`;
		// Deliberately points at the owner rather than the machine: unlike the reason
		// above, a capable worker *is* connected — it just isn't allowed this phase here
		// (issue #509), and only its owner can widen that.
		case 'phase-not-permitted':
			return `No enrolled worker for ${owner} is allowed the '${context.phase}' phase in this project. A worker owner chooses which pipeline phases their worker may be given per project enrollment; widen that selection on the worker's detail screen — this work waits until one permits the phase.`;
		// Names the task's repository, because that is what an operator has to act on:
		// no available machine holds a checkout of it (issues #714, #1056), so the fix is
		// a machine pointed at *this* repository rather than anything about the phase, the
		// CLI, or the enrollment.
		case 'repository-mismatch':
			return `No enrolled worker for ${owner} holds a checkout of '${context.repository}' — every available machine holds checkouts of other repositories only. Give a worker a checkout of that repository (SWARM_WORKER_REPO_ROOT takes several, separated by ':') or enroll one that already holds it — this work waits until one does.`;
		// Phase-specific by construction (issue #1419): only Resolve problem refuses with
		// either. The first names the floor and the two ways to meet it; the second names
		// the machine it waits for and says plainly that nothing is wrong.
		case 'admin-owned-worker-required':
			return `Resolve problem runs only on a worker whose owner is a project administrator of '${context.projectId}' or an installation administrator — the agent's SWARM tools act with that owner's rights. No enrolled worker here has such an owner (${describeNotConsidered(context.notConsideredCount ?? 0)} not considered). Enroll a worker owned by a project or installation administrator, or make an existing worker's owner a project administrator — this work waits until one is available.`;
		case 'instance-admin-worker-busy':
			return `Resolve problem prefers workers owned by an installation administrator, and worker '${context.waitingForWorker ?? 'unknown'}' is one — it is connected and can run this phase but every slot is taken. Waiting for it rather than using a project administrator's worker; nothing needs fixing.`;
	}
}

/**
 * The `cli-logged-out` refusal (issue #1500): which machine needs which CLI logged
 * in, how to do it — Claude's own recovery copy where the CLI is Claude — that the
 * work resumes by itself once the login works again, and that the machine's other
 * CLIs are unaffected.
 */
function cliLoggedOutMessage(
	owner: string,
	context: Parameters<typeof ineligibilityMessage>[1],
): string {
	const pairs = context.loggedOut ?? [];
	const named =
		pairs.length > 0
			? pairs.map((pair) => `worker '${pair.worker}' (${pair.cli})`).join(', ')
			: `the machines that could run it (${context.clis.join(', ')})`;
	const claudeHint = pairs.some((pair) => pair.cli === 'claude')
		? ` For claude: ${CLAUDE_AUTH_RECOVERY}.`
		: '';
	return `No enrolled worker for ${owner} can run any configured model target for this phase (${context.clis.join(', ')}) right now — the CLI needs a login on ${named}: a run there reported that the CLI is not logged in. Log that CLI in on that machine.${claudeHint} Nothing needs to change in SWARM: this work resumes by itself once the login works again. Other CLIs on the same machine are unaffected.`;
}

/**
 * The terminal text for a pinned continuation whose machine lost its transport and
 * did not come back within the bounded wait (issue #1141) — posted on the item and
 * written onto the run once the worker stops waiting. It names the machine, how long
 * SWARM waited, and the two operator actions; neither is automatic, because falling
 * back to another machine is exactly the silent start-over the pin exists to prevent.
 */
export function preservedWorkerLostTransportExpiredMessage(
	worker: string,
	waitedMs: number,
): string {
	return `This run continues work preserved on worker '${worker}', so it can only run there. That machine lost its connection to SWARM while running this phase, and in the ${describeWaitDuration(waitedMs)} since then it has not been available to take this run, so SWARM has stopped waiting. The preserved work is kept. Either bring '${worker}' back online and use "Retry now" to continue from the preserved work there, or use "Reset & restart" to give the preserved work up and restart this phase from scratch on any worker.`;
}

/**
 * A wait length as an operator reads it — whole hours from two hours up ("24 hours",
 * even when the re-check cadence made it a few minutes more), minutes below that.
 */
function describeWaitDuration(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
	return `${Math.round(minutes / 60)} hours`;
}

/**
 * The availability the predicate judges, with transport connectivity folded in
 * (issue #407): when a connectivity predicate is supplied a candidate is
 * `connected` only if its DB lease is live *and* it holds a socket on this router,
 * so the deterministic first-free/affinity walk skips a live-lease-only worker as
 * `worker-unavailable` rather than choosing an unreachable one. Without a
 * predicate the availability snapshot is returned untouched (the in-process path).
 */
function resolveAvailability(
	candidate: WorkerDispatchCandidate,
	isWorkerConnected: ((workerId: string) => boolean) | undefined,
): WorkerAvailability {
	if (!isWorkerConnected) return candidate.availability;
	return {
		...candidate.availability,
		connected: candidate.availability.connected && isWorkerConnected(candidate.worker.id),
	};
}

/**
 * The repository one *contender's* candidate is judged against (issue #714). A
 * demand that names its repository is judged against it — the same narrowing this
 * gate applies to its own dispatch. A demand that names **none** must not be
 * narrowed by a guess ({@link RunnableDispatchDemand.repository}), so the check is
 * made vacuous by judging the candidate against its *own* declaration rather than by
 * giving the predicate an optional field that every real dispatch could then forget
 * to fill.
 */
function repositoryForDemand(
	demand: RunnableDispatchDemand,
	candidate: WorkerDispatchCandidate,
): string {
	// Any entry of the candidate's own set matches itself, so its first one is enough;
	// the `?? ''` tail is unreachable as a comparison: a candidate that declared
	// nothing clears the predicate's repository check whatever it is given.
	return demand.repository ?? candidate.worker.repositories[0] ?? '';
}

/**
 * The workers that could serve one *other* runnable dispatch, under the same
 * target-priority-first rule this gate applies to its own (issue #533): the first
 * target any worker can run decides the demand, and the demand is that target's
 * eligible workers. Judged against every project candidate, since affinity is not
 * reconstructable here ({@link RunnableDispatchDemand}).
 */
function eligibleWorkersForDemand(
	candidates: WorkerDispatchCandidate[],
	demand: RunnableDispatchDemand,
	availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability,
): string[] {
	for (const target of demand.targets) {
		const eligible = candidates
			.filter(
				(candidate) =>
					evaluateWorkerEligibility({
						worker: candidate.worker,
						enrollment: candidate.enrollment,
						availability: availabilityOf(candidate),
						target,
						phaseDefaultCli: demand.phaseDefaultCli,
						phase: demand.phase,
						repository: repositoryForDemand(demand, candidate),
						// The same constraint this gate applies to its own dispatch (issue
						// #981): a machine cooling on a contender's CLI is not an option that
						// contender has, so counting it would make the contender look less
						// constrained than it is and could divert this dispatch for contention
						// that cannot happen.
						rateLimitedClis: candidate.rateLimitedClis,
						// Likewise a logged-out CLI (issue #1500) is not an option it has.
						loggedOutClis: candidate.loggedOutClis,
					}).eligible,
			)
			.map((candidate) => candidate.worker.id);
		if (eligible.length > 0) return eligible;
	}
	return [];
}

/**
 * How many runs each connected candidate could still take: its enrollment's
 * allocation less what it is already executing for this project. The pool matching
 * needs the *count* rather than the free/busy bit the eligibility predicate returns,
 * so a worker allocated two slots can serve two runnable dispatches at once.
 */
function freeSlotsByWorker(
	candidates: WorkerDispatchCandidate[],
	availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability,
): Map<string, number> {
	const slots = new Map<string, number>();
	for (const candidate of candidates) {
		const availability = availabilityOf(candidate);
		if (!availability.connected) continue;
		const free = candidate.enrollment.concurrencyAllocation - availability.activeRuns;
		if (free > 0) slots.set(candidate.worker.id, free);
	}
	return slots;
}

/**
 * Drop the machines this run is to be passed over on — those already known not to
 * hold its commit (issue #1018), and those whose transport was lost under it (issue
 * #1075) — but only while that leaves somebody.
 *
 * The whole defect this answers is that selection is deterministic: the roster is
 * walked in the project's configured order and the first eligible machine wins, so a
 * worker at the front that cannot serve the commit won every retry and the operator's
 * only escape was suspending its enrollment by hand. Excluding it is therefore a
 * *preference between eligible machines*, exactly like the pool's — it never
 * withholds work, and the empty-result fallback is what keeps a commit no machine can
 * fetch from cycling the roster instead of failing on the ordinary budget.
 */
function preferWorkersNotPassedOver(
	eligible: WorkerDispatchCandidate[],
	passedOverWorkerIds: readonly string[] | undefined,
): WorkerDispatchCandidate[] {
	if (!passedOverWorkerIds?.length) return eligible;
	const excluded = new Set(passedOverWorkerIds);
	const preferred = eligible.filter((candidate) => !excluded.has(candidate.worker.id));
	return preferred.length > 0 ? preferred : eligible;
}

/**
 * The soonest of two cool-down expiries, either of which may be absent (issue
 * #981). Soonest rather than latest because the first record to lapse is the first
 * re-check that can select somebody, so it is the instant the refusal message
 * should name.
 */
function earlierCoolDown(current: Date | undefined, next: Date | undefined): Date | undefined {
	if (!next) return current;
	return !current || next < current ? next : current;
}

/**
 * Which of this dispatch's eligible workers to take (issue #533). With one
 * candidate, or without a dispatch id / pool loader, that is the deterministic first
 * one — today's behaviour. Otherwise the project's runnable dispatches are matched
 * against the pool's free slots and this dispatch takes its share, falling back to
 * the first eligible worker whenever the matching left it unplaced: the pool chooses
 * *between* workers and never withholds one (see `./pool-scheduling.ts`).
 */
async function selectEligibleWorker(
	eligible: readonly [WorkerDispatchCandidate, ...WorkerDispatchCandidate[]],
	input: DispatchGateInput,
	options: DispatchGateOptions,
	candidates: WorkerDispatchCandidate[],
	availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability,
): Promise<WorkerDispatchCandidate> {
	const [first] = eligible;
	const dispatchId = input.dispatchId;
	if (eligible.length === 1 || !dispatchId || !options.loadPoolDemands) return first;

	const runnable = await options.loadPoolDemands();
	if (!runnable || runnable.length === 0) return first;

	const self: PoolDemand = {
		dispatchId,
		// This dispatch's own demand is the gate's own walk — the affinity-narrowed,
		// override-pinned set it actually selects from — not the reconstruction the
		// other demands get.
		eligibleWorkerIds: eligible.map((candidate) => candidate.worker.id),
	};
	const demands = runnable.map((demand) =>
		demand.dispatchId === dispatchId
			? self
			: {
					dispatchId: demand.dispatchId,
					eligibleWorkerIds: eligibleWorkersForDemand(candidates, demand, availabilityOf),
				},
	);
	// A dispatch missing from its own project's runnable set (its row was claimed, or
	// the read raced its state transition) ranks last: every demand the caller *did*
	// report is a known-runnable one, and this dispatch loses nothing by yielding to
	// them — it still falls back to `first` when the matching has no slot for it.
	if (!demands.some((demand) => demand.dispatchId === dispatchId)) demands.push(self);

	const pooled = selectPooledWorker(
		{ demands, freeSlots: freeSlotsByWorker(candidates, availabilityOf) },
		dispatchId,
	);
	return eligible.find((candidate) => candidate.worker.id === pooled) ?? first;
}

/**
 * What one walk of the phase's targets over a roster came to: the worker it
 * selected, or every reason the roster's candidates were refused for plus the
 * soonest cool-down among them (issue #981).
 */
type TargetWalkOutcome =
	| { selection: DispatchSelection }
	| { reported: Set<IneligibilityReason>; coolingUntil?: Date; loggedOut?: LoggedOutPair[] };

/** One `(worker, CLI)` pair the gate refused as logged out (issue #1500). */
interface LoggedOutPair {
	/** The worker's display name, or its id when it has none. */
	worker: string;
	cli: AgentCli;
}

/** `pairs` plus `next`, unless that `(worker, CLI)` pair is already named. */
function withLoggedOutPair(
	pairs: LoggedOutPair[] | undefined,
	next: LoggedOutPair,
): LoggedOutPair[] {
	const known = pairs ?? [];
	return known.some((pair) => pair.worker === next.worker && pair.cli === next.cli)
		? known
		: [...known, next];
}

/** Both lists' pairs, each named once — for merging two walks (issue #1500). */
function mergeLoggedOut(
	a: LoggedOutPair[] | undefined,
	b: LoggedOutPair[] | undefined,
): LoggedOutPair[] | undefined {
	if (!a?.length) return b;
	return (b ?? []).reduce(withLoggedOutPair, a);
}

/**
 * Walk `input.targets` in priority order over `roster` (already pinned, affinity- and
 * — for Resolve problem — tier-narrowed) and take, for the first target any of them
 * can run, an eligible worker: the pass-over preference (issues #1018, #1075) and the
 * pool (issue #533) choose between them. Pool contention is still judged against the
 * whole project's `candidates`, never just `roster`.
 */
async function walkTargets(
	roster: WorkerDispatchCandidate[],
	context: {
		input: DispatchGateInput;
		options: DispatchGateOptions;
		candidates: WorkerDispatchCandidate[];
		availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability;
		assigned: { user: { id: string } } | undefined;
		pinned: DispatchGateInput['preservedWorker'];
	},
): Promise<TargetWalkOutcome> {
	const { input, options, candidates, availabilityOf, assigned, pinned } = context;
	const reported = new Set<IneligibilityReason>();
	// The soonest instant any cool-down refusal lapses (issue #981), so an aggregated
	// `cli-rate-limited` message can say when the work actually resumes rather than
	// only that it is waiting. Soonest rather than latest: the first record to lapse
	// is the first re-check that can select somebody.
	let coolingUntil: Date | undefined;
	// Every logged-out `(worker, CLI)` pair refused on the way (issue #1500), so the
	// refusal message names exactly which machine needs which CLI logged in.
	let loggedOut: LoggedOutPair[] | undefined;
	for (const [targetIndex, target] of input.targets.entries()) {
		const eligible: WorkerDispatchCandidate[] = [];
		for (const candidate of roster) {
			const verdict = evaluateWorkerEligibility({
				worker: candidate.worker,
				enrollment: candidate.enrollment,
				availability: availabilityOf(candidate),
				target,
				phaseDefaultCli: input.phaseDefaultCli,
				phase: input.phase,
				repository: input.repository,
				rateLimitedClis: candidate.rateLimitedClis,
				loggedOutClis: candidate.loggedOutClis,
			});
			if (verdict.eligible) {
				eligible.push(candidate);
				continue;
			}
			reported.add(verdict.reason);
			if (verdict.reason === 'cli-logged-out') {
				loggedOut = withLoggedOutPair(loggedOut, {
					worker: candidate.worker.displayName || candidate.worker.id,
					cli: resolveTargetCli(target, input.phaseDefaultCli),
				});
			}
			if (verdict.reason === 'cli-rate-limited') {
				coolingUntil = earlierCoolDown(
					coolingUntil,
					candidate.rateLimitedClis.get(resolveTargetCli(target, input.phaseDefaultCli)),
				);
			}
		}
		// Pass over a machine that already failed to obtain this run's commit (issue
		// #1018) or lost its transport under it (issue #1075), while somebody else can
		// take the phase. Applied here rather than to
		// `permitted` above so the fallback means what the acceptance criterion says —
		// "while another *eligible* worker exists" — and so a list that covers every
		// eligible machine simply evaporates, leaving the ordinary first-eligible pick
		// and the ordinary retry budget to bound it.
		const eligibleAfterPassOver = preferWorkersNotPassedOver(eligible, input.passedOverWorkerIds);
		const [firstEligible, ...alternatives] = eligibleAfterPassOver;
		if (!firstEligible) continue;
		const chosen = await selectEligibleWorker(
			[firstEligible, ...alternatives],
			input,
			options,
			candidates,
			availabilityOf,
		);
		return {
			selection: {
				workerId: chosen.worker.id,
				workerName: chosen.worker.displayName,
				ownerUserId: chosen.worker.ownerUserId,
				assignedUserId: assigned?.user.id,
				target,
				targetIndex,
				cli: resolveTargetCli(target, input.phaseDefaultCli),
				skippedClis: input.targets
					.slice(0, targetIndex)
					.map((skipped) => resolveTargetCli(skipped, input.phaseDefaultCli)),
				pinnedToPreservedWorker: pinned !== undefined,
			},
		};
	}
	return { reported, coolingUntil, loggedOut };
}

/**
 * Whether an installation-admin-owned candidate is **busy but able** to run this
 * Resolve problem dispatch (issue #1419): connected, and accepted by the predicate
 * for some target once its slots are imagined free. The predicate judges enrollment,
 * consent and drain before capacity and the repository, phase, CLI and cool-down
 * after it, so every refusal a freed slot would not fix still shows — which is what
 * makes such a worker one the dispatch waits for rather than falls back from.
 */
function isBusyButAble(
	candidate: WorkerDispatchCandidate,
	input: DispatchGateInput,
	availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability,
): boolean {
	if (!availabilityOf(candidate).connected) return false;
	return input.targets.some(
		(target) =>
			evaluateWorkerEligibility({
				worker: candidate.worker,
				enrollment: candidate.enrollment,
				availability: { connected: true, activeRuns: 0 },
				target,
				phaseDefaultCli: input.phaseDefaultCli,
				phase: input.phase,
				repository: input.repository,
				rateLimitedClis: candidate.rateLimitedClis,
				loggedOutClis: candidate.loggedOutClis,
			}).eligible,
	);
}

/**
 * Resolve problem's tier-first walk (issue #1419): the floor, then the
 * installation-admin-owned tier, the wait for a busy one of those, and only then the
 * project-admin-owned tier. Both tiers keep candidate order, so the configured order
 * or the rotation still decides within each. Answers either a refusal of its own or
 * the walk's outcome — a selection, or both tiers' refusals merged for the caller's
 * ordinary aggregation. Sets `notConsideredCount` on `messageContext` so every
 * refusal message can say who was left out.
 */
async function walkByOwnerPrivilege(
	permitted: WorkerDispatchCandidate[],
	context: {
		walk: (roster: WorkerDispatchCandidate[]) => Promise<TargetWalkOutcome>;
		input: DispatchGateInput;
		availabilityOf: (candidate: WorkerDispatchCandidate) => WorkerAvailability;
		pinned: DispatchGateInput['preservedWorker'];
		messageContext: Parameters<typeof ineligibilityMessage>[1];
	},
): Promise<TargetWalkOutcome | Extract<GateDecision, { status: 'ineligible' }>> {
	const { walk, input, availabilityOf, pinned, messageContext } = context;
	const admins = permitted.filter((c) => c.ownerPrivilege !== 'none');
	messageContext.notConsideredCount = permitted.length - admins.length;
	if (admins.length === 0) {
		return {
			status: 'ineligible',
			reason: 'admin-owned-worker-required',
			message: ineligibilityMessage('admin-owned-worker-required', messageContext),
		};
	}
	const instanceTier = admins.filter((c) => c.ownerPrivilege === 'instanceAdmin');
	const projectTier = admins.filter((c) => c.ownerPrivilege === 'projectAdmin');
	const fromInstanceTier = await walk(instanceTier);
	if ('selection' in fromInstanceTier) return fromInstanceTier;
	// A pinned continuation already waits for its one machine, on #567's own unbounded
	// terms, so it never takes this bounded wait instead.
	const busy = pinned
		? undefined
		: instanceTier.find((c) => isBusyButAble(c, input, availabilityOf));
	if (busy) {
		return {
			status: 'ineligible',
			reason: 'instance-admin-worker-busy',
			message: ineligibilityMessage('instance-admin-worker-busy', {
				...messageContext,
				waitingForWorker: busy.worker.displayName,
			}),
		};
	}
	const fromProjectTier = await walk(projectTier);
	if ('selection' in fromProjectTier) return fromProjectTier;
	return {
		reported: new Set([...fromInstanceTier.reported, ...fromProjectTier.reported]),
		coolingUntil: earlierCoolDown(fromInstanceTier.coolingUntil, fromProjectTier.coolingUntil),
		loggedOut: mergeLoggedOut(fromInstanceTier.loggedOut, fromProjectTier.loggedOut),
	};
}

/**
 * Decide whether — and where — this dispatch may run. Reads only; it never
 * mutates an enrollment, session, or run, and it is safe to call again on every
 * retry (which is exactly how revocation between attempts takes effect).
 */
export async function evaluateDispatchEligibility(
	input: DispatchGateInput,
	options: DispatchGateOptions = {},
): Promise<GateDecision> {
	const roster = await listProjectDispatchCandidates(input.projectId);
	// No enrollments: this project is not federated, so there is no other user's
	// machine to gate. The local worker runs it, exactly as before #130.
	if (roster.length === 0) return { status: 'unfederated' };
	// "Shuffle workers" (issue #1416) reorders the whole roster once, here, and
	// changes nothing else: every step below — the pin, affinity, the per-target
	// eligibility walk, the pass-over preference, the pool matching and its
	// first-eligible fallback — already preserves candidate order, so the least
	// recently dispatched *eligible* worker is the one preferred, and an ineligible
	// one is still skipped however early it sorts.
	const candidates = input.shuffleWorkers ? orderForRotation(roster) : roster;

	const clis = [
		...new Set(input.targets.map((target) => resolveTargetCli(target, input.phaseDefaultCli))),
	];
	// A continuation whose machine nobody recorded (issue #954). Refused here rather
	// than routed unpinned: the checkout is machine-local, so handing it to whichever
	// worker is free re-runs the phase from scratch at full cost with nothing saying
	// so — the same defect the pin itself exists to prevent, and one no amount of
	// waiting fixes, since the record was never written.
	//
	// Its position is the whole unfederated carve-out: a project with no enrolled
	// workers returned above, so its continuations keep running exactly as they do
	// today. That makes the exemption structural rather than a special case, and it
	// is why this sits ahead of affinity resolution but behind the roster read.
	if (input.preservedWorkerUnknown) {
		return {
			status: 'ineligible',
			reason: 'preserved-worker-unknown',
			message: ineligibilityMessage('preserved-worker-unknown', {
				projectId: input.projectId,
				clis,
				phase: input.phase,
				repository: input.repository,
			}),
		};
	}

	// Resolving the assignee is what *applies* affinity, so a phase that is not
	// affinity-gated skips it entirely rather than resolving and then ignoring the
	// answer (issue #469). That keeps every downstream consequence consistent: no
	// narrowed `permitted` set, no `assignedUserId` on the selection, and no
	// `assignee-worker-unavailable` framing — all of which would otherwise describe a
	// wait for the assignee's own worker that this phase is not waiting for.
	const assigned =
		input.workItem &&
		input.pm?.supportsAssignees &&
		isAffinityGatedPhase(input.phase, input.requireAssignee)
			? await resolveAssignedUser(input.workItem, input.pm.type)
			: undefined;
	// A pin outranks affinity, and replaces it rather than composing with it (issue
	// #567). The two can only disagree when the item's assignee changed after the
	// checkout was preserved, and intersecting them would then narrow to nothing and
	// wait forever for a machine that cannot hold the state anyway. The preserved
	// machine was itself chosen through affinity on the attempt that stopped, so
	// honouring it is the closer reading of the assignment; an operator who wants the
	// work moved gives the preserved state up with "Reset & restart".
	const pinned = input.preservedWorker;
	const permitted = pinned
		? candidates.filter((c) => c.worker.id === pinned.id)
		: assigned
			? candidates.filter((c) => c.worker.ownerUserId === assigned.user.id)
			: candidates;
	const messageContext: Parameters<typeof ineligibilityMessage>[1] = {
		projectId: input.projectId,
		assignee: assigned?.assignee.handle,
		clis,
		phase: input.phase,
		repository: input.repository,
		preservedWorker: pinned?.name ?? pinned?.id,
		preservedWorkerLostTransportUntil: pinned?.lostTransportWaitEndsAt,
	};
	if (permitted.length === 0) {
		// A pinned machine that is not a candidate at all — unenrolled since, or its
		// enrollment withdrawn — is still the only machine that can continue this run,
		// so this is a wait for it, not a roster problem to report.
		const emptyReason: DispatchIneligibilityReason = pinned
			? 'preserved-worker-unavailable'
			: 'assignee-worker-unavailable';
		return {
			status: 'ineligible',
			reason: emptyReason,
			message: ineligibilityMessage(emptyReason, messageContext),
		};
	}

	// Target priority first, worker choice second: a configured preference for a CLI
	// outranks a free worker that can only serve a lower-priority target. Only *which*
	// of the chosen target's eligible workers wins is a pool decision (issue #533) —
	// target priority is a hard rule the pool never trades away, so the walk still
	// stops at the first target any worker can run.
	const availabilityOf = (candidate: WorkerDispatchCandidate): WorkerAvailability =>
		resolveAvailability(candidate, options.isWorkerConnected);
	const walk = (roster: WorkerDispatchCandidate[]) =>
		walkTargets(roster, { input, options, candidates, availabilityOf, assigned, pinned });

	// Resolve problem routes by the owner's privilege on the project (issue #1419) —
	// see the module comment. Applied after the pin and affinity narrowing, so it only
	// ever narrows further. Every other phase walks the permitted set as it always has.
	const outcome =
		input.phase === 'resolve-problem'
			? await walkByOwnerPrivilege(permitted, {
					walk,
					input,
					availabilityOf,
					pinned,
					messageContext,
				})
			: await walk(permitted);
	if ('status' in outcome) return outcome;
	if ('selection' in outcome) return { status: 'selected', selection: outcome.selection };
	const { reported, coolingUntil, loggedOut } = outcome;

	// An assignee whose own workers are merely busy/offline is the scheduler-level
	// verdict, not a per-worker one: the work waits for *that user's* worker. A pin
	// narrows the same way and takes precedence, since it narrowed the candidate set.
	//
	// Only `worker-unavailable` is re-framed. A structural refusal from the pinned
	// machine (consent revoked, enrollment suspended, the phase no longer permitted
	// there) keeps its own actionable text and its own bounded budget: those name
	// something only an operator can fix and will not resolve on their own, so waiting
	// on them forever would be the wrong answer. A pinned continuation whose machine
	// is cooling aggregates to `cli-rate-limited` rather than `worker-unavailable`
	// (issue #981), so it too keeps its own text and its own bounded budget — which is
	// correct, because that wait really does end by itself at a named instant. A
	// pinned machine whose CLI is logged out likewise keeps `cli-logged-out` (issue
	// #1500): its text names the login that ends the wait, which "waiting for the
	// machine" would hide.
	const aggregated = aggregateReason(reported);
	const reason: DispatchIneligibilityReason =
		aggregated !== 'worker-unavailable'
			? aggregated
			: pinned
				? 'preserved-worker-unavailable'
				: assigned
					? 'assignee-worker-unavailable'
					: aggregated;
	return {
		status: 'ineligible',
		reason,
		message: ineligibilityMessage(reason, { ...messageContext, coolingUntil, loggedOut }),
	};
}
