/**
 * Stage a fleet update into **waves that halt on a build a machine says it cannot
 * take** (issue #940) — the control-plane policy `workers.startFleetUpdate` /
 * `workers.fleetUpdateStatus` program against, sitting beside the other `src/api/`
 * helper modules (`./worker-update-fanout.ts`, `./worker-access.ts`) rather than
 * inside a router.
 *
 * **A machine that stops answering is given up on rather than waited for** (issue
 * #1064). Silence is not a verdict on the build: a machine nobody can reach has said
 * nothing about it, so after {@link ABANDON_AFTER_MS} the rollout settles that member
 * `failed` with the reason in its own line, hands its machine back to the dispatch
 * pool and **carries on with the rest of the fleet**. A machine that *refuses* for
 * reasons of its own — a failed fetch, a dirty install root, a busy peer — is treated
 * the same way: settled `failed` in its own words, and the rollout carries on. The
 * halts that remain are the two a machine answered about the *build* — a reported
 * `failed`, and coming back on the build it was asked to leave — and one the fleet
 * answers together: machines on {@link MAX_CONSECUTIVE_FAILED_HOSTS} different hosts
 * failing in a row, which is what a build or a target no machine can take looks like
 * from the control plane.
 *
 * It lives here rather than under `src/identity/` for one concrete reason: it
 * drives phase 1's `fanOutWorkerUpdate`, which is `src/api/` policy, and nothing
 * under `src/identity/` or `src/db/` imports `src/api/`. Only the *vocabulary* is a
 * domain fact, and that is where it stays (`../identity/worker-update-rollout.ts`),
 * so the schema and the repository can import it without either direction
 * inverting.
 *
 * **What is new here and what is not.** Nothing about the per-machine lifecycle
 * moves: a wave's members are asked through the very same `fanOutWorkerUpdate`,
 * which writes the same row, publishes the same notification, sends the same frame
 * and meets the same daemon decision layer. What is new is that the rollout now
 * *drains* the machines itself, a bounded number at a time, waits for each wave to
 * come back on the new build before starting the next, returns them to the pool,
 * and stops the whole thing when one of them says the build is bad.
 *
 * **Advancing mostly happens with nobody watching.** Since issue #941 this same
 * `advanceRollout` is hooked onto the events the control plane already sees — a
 * machine's update report, its handshake, and a periodic tick
 * (`../router/worker-rollout-advance.ts`) — so a started rollout finishes, or halts,
 * without the operator running anything again. Re-running `swarm workers update
 * --all <ref>` still advances it and prints where every member stands, exactly as
 * re-running `swarm workers drain` is already the supported way to poll a drain; it
 * is now the manual nudge and the readout rather than the only path forward. Which
 * caller drove an advance changes nothing about it: every step is decided from
 * durable state under the row lock, so the triggers and the operator cannot disagree.
 *
 * **The draining precondition is not relaxed, it is satisfied.** Phase 1 could only
 * ask machines an operator had already drained by hand, which is what kept it from
 * taking a fleet's capacity down — and also what kept it from being a rollout. Here
 * the wave bound does that job instead: at most `waveSize` machines are out of the
 * pool at any instant, and a machine is signalled only once it has gone idle, so
 * draining still never interrupts a run.
 *
 * **There is no resume and no cancel.** A halted rollout is terminal, the way issue
 * #933 has no cancel for a single request: the way forward is to fix the build and
 * start a new rollout, which is possible precisely because only an `in_progress`
 * rollout blocks a new one.
 *
 * **A rollout has a scope since issue #1024**, and almost nothing here reads it. The
 * scope decides two things and no third: *which machines* `startRollout` names
 * (`listWorkersForOwner` or `listAllWorkers` grouped by owner), and whether a member
 * whose machine **answered badly** goes back in the dispatch pool
 * (`rolloutReleasesFailedMembers` — an installation-wide rollout drained a machine
 * belonging to somebody who never asked, so it returns every one of them). A member
 * the rollout **gave up on** is released whatever the scope ({@link abandonVerdict}),
 * which is not an exception to that rule so much as the other side of it. Everything
 * else — the wave bound, the idle wait, the come-back verdict, the halt, the
 * stand-down, the drain hand-off — is scope-blind and is the same code for both. A
 * third rule lives here rather than in an index because no key expresses it: an
 * installation-wide rollout and an owner-scoped one must never be live together,
 * since the former overlaps every one of the latter.
 */

import { settleWorkerUpdateComeBack } from '../db/repositories/runsRepository.js';
import {
	advanceUnderRolloutLock,
	createRollout,
	findAnyInProgressOwnerRollout,
	findInProgressInstallationRollout,
	findInProgressRolloutForOwner,
	findLatestInstallationRollout,
	findLatestRolloutForOwner,
	findRolloutHoldElsewhere,
	type MemberPatch,
	type RolloutWriter,
	readRollout,
} from '../db/repositories/workerUpdateRolloutsRepository.js';
import type { Worker } from '../identity/worker.js';
import { deriveWorkerRunState } from '../identity/worker-enrollment-service.js';
import {
	getWorkers,
	listAllWorkers,
	listWorkersForOwner,
	setWorkerDraining,
	withdrawWorkerUpdateRequest,
} from '../identity/worker-service.js';
import {
	getLiveSessionForWorker,
	getRetainedSessionForWorker,
	type WorkerSession,
} from '../identity/worker-session-service.js';
import {
	DEFAULT_ROLLOUT_WAVE_SIZE,
	isCommittedMemberState,
	isHaltingUpdateStatus,
	isMachineLocalUpdateStatus,
	isRestartingUpdateStatus,
	isSettledMemberState,
	rolloutReleasesFailedMembers,
	type WorkerUpdateRollout,
	type WorkerUpdateRolloutMember,
	type WorkerUpdateRolloutScope,
} from '../identity/worker-update-rollout.js';
import {
	NEVER_CAME_BACK_CLAUSE,
	neverCameBackRunError,
	WORKER_UPDATE_COME_BACK_WINDOW_MS,
} from '../identity/worker-update-run.js';
import { buildIsOnTarget, type WorkerUpdateStatus } from '../lib/build-identity.js';
import { fanOutWorkerUpdate } from './worker-update-fanout.js';

/**
 * How long the rollout waits on a machine that has stopped answering before it gives
 * up on that machine and carries on with the rest of the fleet (issue #1064).
 *
 * **One number for the two ways a machine goes quiet** — it applied and never came
 * back ({@link decideComeBack}), or it was signalled and dropped its session before
 * reporting anything ({@link decideSilence}) — because they are the same fact: the
 * control plane cannot reach it, and nothing it could say is going to arrive. Neither
 * is a verdict on the *build*, which is why neither halts; see
 * {@link abandonVerdict}.
 *
 * Two minutes is `OFFLINE_SILENCE_FLOOR_MS` (`../router/worker-liveness.ts`) — the
 * instant the control plane already calls a machine *probably gone* — so the rollout
 * stops waiting exactly when the rest of the control plane has stopped expecting it.
 * It still leaves room for a couple of restart attempts: the reconnect ladder is
 * capped at a jittered 30s (`DEFAULT_BACKOFF.maxMs`,
 * `../transport/worker-client.ts`) and a LaunchAgent's `ThrottleInterval` is 30s.
 * Nothing of the machine's own work is inside it either way — the daemon reports
 * `applied` and only then releases its session and exits, so none of
 * `src/worker/self-update.ts`'s long command timeouts is being raced — and a machine
 * that is *holding* its session while it builds is never settled by this at all
 * ({@link decideSilence}), so this is a bound on silence and never on how long an
 * apply may take.
 *
 * Coded rather than configurable, like `MAX_FAILED_STARTS` next door: a larger number
 * only lengthens how long one unreachable machine holds a fleet up. Since issue #1510
 * the number lives beside the worker-update run's own vocabulary
 * (`WORKER_UPDATE_COME_BACK_WINDOW_MS`), because the run gives up on a machine that
 * applied over exactly the same window — the run and the rollout must settle on the
 * same fact, not on two clocks.
 */
const ABANDON_AFTER_MS = WORKER_UPDATE_COME_BACK_WINDOW_MS;

/** {@link ABANDON_AFTER_MS} in the whole minutes the operator-facing messages name it by. */
const ABANDON_AFTER_MINUTES = Math.round(ABANDON_AFTER_MS / 60_000);

/**
 * On how many **different hosts** machines may fail in a row — given up on, or
 * refusing for reasons of their own — before the rollout stops trusting the build
 * rather than the machines (issue #1064).
 *
 * {@link ABANDON_AFTER_MS} made one unreachable machine cost the fleet two minutes
 * instead of a halt, and a machine-local refusal costs it nothing at all, which is
 * right for a laptop that was closed or a host whose fetch broke and wrong for a build
 * that cannot start anywhere — that one is silent, or refused, on *every* machine, so
 * without a brake the rollout would march the whole fleet through it. Three is the
 * smallest run that cannot be a coincidence of one operator's machines going away.
 *
 * **Hosts, not workers.** Several daemons often share one host and one install root,
 * so one host's trouble — a closed lid, a broken fetch — fails each of them in turn.
 * Counted per worker, a single host with three daemons reached the threshold on its
 * own and stood the rest of the fleet down (observed 2026-10-25). A host is read off
 * the daemon's self-reported `hostname`, falling back to the worker itself when it
 * declared none, so an unknown host is never merged with another.
 *
 * A flat count rather than a share of the fleet: a share means a four-host
 * installation and a forty-host one stop at wildly different absolute costs, and the
 * thing being detected — a build that starts nowhere — is not proportional to fleet
 * size. Coded rather than configurable, like {@link ABANDON_AFTER_MS}.
 */
const MAX_CONSECUTIVE_FAILED_HOSTS = 3;

/** One machine's line in a rollout readout — its member row plus the label an operator reads it by. */
export interface RolloutMemberView extends WorkerUpdateRolloutMember {
	displayName: string;
	/**
	 * Who owns the machine, read straight off the `Worker` the pass already loaded
	 * (issue #1024) — `null` for a member whose row has gone, exactly as
	 * `displayName` falls back to the id for one.
	 *
	 * An id and not a name: turning it into a person is a `listUsers()` read, which is
	 * the router's to make and to justify against its own caller. The policy module
	 * resolves no users.
	 */
	ownerUserId: string | null;
	/**
	 * Whether the rollout **gave up on** this machine rather than heard it answer badly
	 * ({@link abandonVerdict}, issue #1064). Both settle `failed`, but only an answer
	 * can leave the machine drained — one the rollout gave up on was handed back to the
	 * pool as it was abandoned — so a readout that names the undrain a failure needs
	 * has to tell the two apart, and is told here rather than left to guess from the
	 * outcome vocabulary.
	 */
	abandoned: boolean;
}

/** A rollout as the API surfaces answer it. */
export interface RolloutView {
	rollout: WorkerUpdateRollout;
	members: RolloutMemberView[];
}

/**
 * What a `startRollout` call did. Four outcomes rather than a view alone, because
 * the caller words three of them differently:
 *
 * - `started` — a new rollout, with its first wave already drained and signalled.
 * - `advanced` — one was already in progress **for this same target**, so this call
 *   advanced it. Asking for the build a rollout is already moving to must never be an
 *   error: it is how an operator nudges and reads one, even though since issue #941
 *   the rollout no longer needs the nudge to finish.
 * - `conflict` — one is in progress for a **different** target. Two *live* rollouts
 *   over the same machines would drain and undrain each other's members, so this is
 *   refused naming the status command rather than silently re-targeting a fleet
 *   mid-move. A **halted** rollout never refuses one, by design — starting a new
 *   rollout is the documented way past a halt — so since issue #1023, when it goes on
 *   advancing to settle what it had committed to, the two do overlap on the same
 *   machines. That overlap is bounded instead of refused: a machine is held by at
 *   most one of them, the drain is handed on rather than undrained under the other
 *   (`ownsTheDrain` / `returnToPool`), and the halted one signals nothing further.
 * - `blocked-by-other-scope` — a rollout of the **other** scope is in progress
 *   (issue #1024). Two rollouts whose member sets overlap would drain and undrain
 *   each other's members, and an installation-wide rollout overlaps every
 *   owner-scoped one, so neither kind may start while the other is moving. `view` is
 *   the rollout that is in the way, so the caller can name where to go and look.
 * - `no-machines` — the caller operates none, so there is nothing to roll out and
 *   no rollout is recorded. An honest empty answer, not an error, exactly as
 *   `requestUpdateForMine` answers an operator with no machines.
 * - `all-current` — every machine in scope already declares the target commit
 *   (issue #1146), so there is nothing to move and, again, no rollout is recorded and
 *   nothing is drained. A machine whose build cannot be compared — none declared, or a
 *   branch or tag target — keeps this from answering.
 */
export type StartRolloutResult =
	| { outcome: 'started'; view: RolloutView }
	| { outcome: 'advanced'; view: RolloutView }
	| { outcome: 'conflict'; view: RolloutView }
	| { outcome: 'blocked-by-other-scope'; view: RolloutView }
	| { outcome: 'no-machines' }
	| { outcome: 'all-current' };

/** The fields a caller supplies to start a rollout. */
export interface StartRolloutInput {
	/**
	 * Who is asking. For `scope: 'owner'` it is also whose machines are moved; for
	 * `scope: 'installation'` it is only the administrator the per-machine requests are
	 * recorded under (issue #1024).
	 */
	ownerUserId: string;
	/** Which machines to move — the caller's own fleet, or every machine registered. */
	scope: WorkerUpdateRolloutScope;
	target: string;
	/** Omit for {@link DEFAULT_ROLLOUT_WAVE_SIZE}; ignored when an existing rollout is advanced. */
	waveSize?: number;
}

/**
 * Start a rollout over the machines `scope` names — or advance the one already
 * moving to this same target.
 *
 * **Membership is the scope, and nothing else about the state machine moves.** An
 * owner-scoped rollout is `listWorkersForOwner` order, which is what `swarm workers
 * list` already prints, so the order a rollout moves a fleet in is the order the
 * operator read it in. An installation-scoped one is `listAllWorkers` grouped by
 * `ownerUserId` — one contiguous block per owner, which is the axis an administrator
 * reads a fleet report along, and a stable sort so `listAllWorkers`' own oldest-first
 * order holds inside each block. Be honest about what that key buys: `ownerUserId` is
 * a uuid, so the blocks come out *grouped but arbitrarily ordered*, unlike
 * `requestUpdateForInstallation`, which sorts by the owner's `identifier`. That is the
 * right trade here — resolving users is a `listUsers()` read and this is a policy
 * module — and the router can re-sort by identifier after labelling, where the names
 * already are.
 *
 * A new rollout is advanced once before it is returned, so starting one *is*
 * draining and signalling its first wave rather than recording an intention.
 *
 * **Two uniqueness rules are the insert's own partial unique indexes**, not the read
 * above them: two `swarm workers update --all` calls landing at the same instant
 * would both find nothing and both insert. The loser's `23505` is caught here and
 * re-resolved against whatever actually won, so a race produces the same answer as
 * arriving second.
 *
 * **The cross-scope refusal is a read, because no single key expresses it.** An
 * installation-wide rollout overlaps every owner-scoped one by construction, so the
 * two must never be live together — but "no rollout of the other scope exists" is not
 * a value any index can be unique on. The residual same-instant race that leaves is
 * bounded rather than closed: `reassertDrain` re-drains its whole wave on every pass,
 * so a member undrained out from under the current wave is taken back on the next
 * advance. What it does not cover is a machine the other rollout has already settled
 * and released, which is the cost of not having a key for it.
 */
export async function startRollout(input: StartRolloutInput): Promise<StartRolloutResult> {
	const waveSize = input.waveSize ?? DEFAULT_ROLLOUT_WAVE_SIZE;
	const existing =
		input.scope === 'installation'
			? await findInProgressInstallationRollout()
			: await findInProgressRolloutForOwner(input.ownerUserId);
	if (existing) return await resolveAgainstExisting(existing, input.target);

	const blocking = await findRolloutOfOtherScope(input.scope);
	if (blocking) {
		const view = await readRolloutView(blocking.id);
		if (view) return { outcome: 'blocked-by-other-scope', view };
		// It finished between the two reads; carry on rather than refusing over a
		// rollout that no longer exists, exactly as `resolveAgainstExisting` does.
	}

	const workers =
		input.scope === 'installation'
			? byOwnerBlock(await listAllWorkers())
			: await listWorkersForOwner(input.ownerUserId);
	if (workers.length === 0) return { outcome: 'no-machines' };
	if (workers.every((worker) => buildIsOnTarget(worker.build, input.target) === true)) {
		return { outcome: 'all-current' };
	}

	let rolloutId: string;
	try {
		const created = await createRollout({
			requestedByUserId: input.ownerUserId,
			scope: input.scope,
			target: input.target,
			waveSize,
			workerIds: workers.map((worker) => worker.id),
		});
		rolloutId = created.rollout.id;
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
		// Lost the race to another call of this same procedure. Whatever won is the
		// rollout in progress now, so answer against it exactly as arriving second would.
		const winner =
			input.scope === 'installation'
				? await findInProgressInstallationRollout()
				: await findInProgressRolloutForOwner(input.ownerUserId);
		if (!winner) throw error;
		return await resolveAgainstExisting(winner, input.target);
	}

	const view = await advanceRollout(rolloutId);
	// Unreachable in practice — the row was just inserted — but the lock answers
	// `undefined` for a rollout that is gone, and inventing a view would be a lie.
	if (!view) throw new Error(`Rollout ${rolloutId} disappeared immediately after it was created`);
	return { outcome: 'started', view };
}

/**
 * A live rollout of the scope this one is *not*, or `undefined` when there is none —
 * the cross-scope refusal's own read (issue #1024). An installation-wide rollout is
 * blocked by any owner's, an owner's by the single installation-wide one.
 */
async function findRolloutOfOtherScope(
	scope: WorkerUpdateRolloutScope,
): Promise<WorkerUpdateRollout | undefined> {
	return scope === 'installation'
		? await findAnyInProgressOwnerRollout()
		: await findInProgressInstallationRollout();
}

/**
 * Every machine on the installation, one contiguous block per owner. A stable sort on
 * `ownerUserId` alone, so each owner's machines keep `listAllWorkers`' own
 * `created_at, id` order inside their block — see {@link startRollout} on what this
 * key does and does not buy.
 */
function byOwnerBlock(workers: Worker[]): Worker[] {
	return [...workers].sort((a, b) =>
		a.ownerUserId < b.ownerUserId ? -1 : a.ownerUserId > b.ownerUserId ? 1 : 0,
	);
}

/** Advance an existing in-progress rollout, or refuse it for naming a different build. */
async function resolveAgainstExisting(
	existing: WorkerUpdateRollout,
	target: string,
): Promise<StartRolloutResult> {
	if (existing.target !== target) {
		const view = await readRolloutView(existing.id);
		if (view) return { outcome: 'conflict', view };
		// It finished between the two reads; fall through to the caller's retry rather
		// than refusing over a rollout that no longer exists.
		return { outcome: 'no-machines' };
	}
	const view = await advanceRollout(existing.id);
	if (!view) return { outcome: 'no-machines' };
	return { outcome: 'advanced', view };
}

/** The owner's most recent owner-scoped rollout, or `null` when they have never started one. */
export async function getRolloutForOwner(ownerUserId: string): Promise<RolloutView | null> {
	const rollout = await findLatestRolloutForOwner(ownerUserId);
	if (!rollout) return null;
	return (await readRolloutView(rollout.id)) ?? null;
}

/**
 * The installation's most recent installation-wide rollout, or `null` when none has
 * ever run (issue #1024) — the installation twin of {@link getRolloutForOwner}, and
 * read-only exactly like it.
 */
export async function getInstallationRollout(): Promise<RolloutView | null> {
	const rollout = await findLatestInstallationRollout();
	if (!rollout) return null;
	return (await readRolloutView(rollout.id)) ?? null;
}

/** One rollout as a view, resolving each member's machine label. */
async function readRolloutView(rolloutId: string): Promise<RolloutView | undefined> {
	const loaded = await readRollout(rolloutId);
	if (!loaded) return undefined;
	const workers = await resolveWorkers(loaded.members);
	return { rollout: loaded.rollout, members: loaded.members.map((m) => withLabel(m, workers)) };
}

/**
 * Move a rollout on by one step, under the rollout row's own lock so two callers
 * cannot both decide the same wave has settled and both drain the next one. Returns
 * `undefined` when no rollout has that id.
 *
 * The order of the steps is the whole design, and each one only ever looks at
 * durable state, so re-running it is a no-op rather than a second effect:
 *
 * 1. **Settle** every member that was signalled, from the answer on its own
 *    `workers` row. `applied` and `adopted` move it on to verification,
 *    `already-current` settles it on the spot (nothing restarted, so there is
 *    nothing to come back from), `failed` settles it badly and **halts**, and
 *    `refused`/`declined` — a reason of that machine's own — settles it badly
 *    *without* halting. A machine that went quiet instead of answering is given up on
 *    after {@link ABANDON_AFTER_MS}, which settles it `failed` *without* halting too.
 * 2. **Verify** every member that applied: it has come back when a daemon has taken
 *    a lease *after the machine reported* *and* the machine is no longer declaring
 *    the build it started from. Not coming back inside {@link ABANDON_AFTER_MS} is the same give-up —
 *    silence names no cause, so the rollout abandons that machine and carries on.
 * 3. **Brake** on a run of failures: once machines on {@link MAX_CONSECUTIVE_FAILED_HOSTS}
 *    different hosts in a row have failed without halting — given up on, or refused —
 *    with none coming back on the new build between them, the build rather than the
 *    machines is what is failing, so the rollout **halts** (issue #1064). One
 *    unreachable or misconfigured host never stops a fleet, however many daemons it
 *    runs; a build that starts nowhere stops one quickly.
 * 4. **Return** each member the rollout is finished with to the dispatch pool, but
 *    only one the rollout drained itself: a machine the operator had drained for
 *    their own reasons is left exactly as they left it. A member whose machine
 *    *answered* and settled `failed` is left drained in an owner-scoped rollout and
 *    returned in an installation-scoped one (issue #1024); one the rollout gave up on
 *    is returned either way ({@link abandonVerdict}).
 * 5. **Stand down** every machine the rollout has not committed to yet, if it has
 *    halted — so a halt leaves the untouched majority of the fleet in the pool.
 * 6. **Leave alone** every queued member whose machine already declares the target
 *    commit, while it is still in progress: it settles `current` without being drained
 *    or asked (issue #1146). A member whose build cannot be compared stays queued.
 * 7. **Advance**, while it is still in progress: take the next `waveSize` queued
 *    members only once nothing is in flight, drain them, and signal the ones that
 *    have gone idle — so only a machine that is outdated, or whose build cannot be
 *    compared, is ever drained. A member still running a phase stays draining and is
 *    signalled on a later advance — draining never interrupts a run. A queued or drained member
 *    whose machine is offline when its turn comes is passed over `skipped` without
 *    being drained or signalled (issue #1071), and the wave fills from the next
 *    connected machine instead.
 * 8. **Complete** when every member has settled.
 */
export async function advanceRollout(rolloutId: string): Promise<RolloutView | undefined> {
	return await advanceUnderRolloutLock(rolloutId, async (loaded, write) => {
		const pass = new AdvancePass(loaded.rollout, loaded.members, write);
		await pass.run();
		return pass.view();
	});
}

/**
 * What one member's durable state says should become of it: the patch to write,
 * whether the machine goes back in the dispatch pool, and the sentence that stops
 * the rollout when this settlement is the one that stops it.
 *
 * Every rule below is a **pure function returning one of these** rather than a
 * method that writes, so the state machine reads as a table of decisions and the
 * class beneath it does nothing but apply them in order. That is also what makes the
 * rules testable against facts alone, with no transaction in sight.
 */
interface MemberVerdict {
	patch: MemberPatch;
	returnToPool?: boolean;
	halt?: string;
	/**
	 * The update request to withdraw as this member settles — set only where the
	 * machine never answered, so the request would otherwise still be outstanding and
	 * be re-pushed to it on its next connection.
	 */
	withdrawRequest?: string;
	/**
	 * The request whose worker-update run this verdict also settles as never having
	 * come back (issue #1510) — set only where a machine that applied is given up on,
	 * so the run stops reading as still restarting at the same instant the member
	 * reads `failed`, and says so in the same words.
	 */
	giveUpRun?: string;
}

/** The message recorded for a member whose machine went quiet before it ever answered. */
const SILENT_MESSAGE =
	`the machine stopped answering for ${ABANDON_AFTER_MINUTES} minutes before it reported ` +
	'what became of the update, so the rollout gave up on it, withdrew the request and ' +
	'returned it to the dispatch pool';

/** The message recorded for a member whose machine applied and was never heard from again. */
export const NEVER_CAME_BACK_MESSAGE = `${NEVER_CAME_BACK_CLAUSE}, so the rollout gave up on it and carried on`;

/** The messages only {@link abandonVerdict} records — how a view tells a give-up from an answer. */
const ABANDON_MESSAGES: ReadonlySet<string> = new Set([SILENT_MESSAGE, NEVER_CAME_BACK_MESSAGE]);

/**
 * Give up on a member whose machine has stopped answering: settle it **`failed`** with
 * the reason in its own line of the readout, hand the machine back to the dispatch
 * pool, and — crucially — **do not halt** (issue #1064).
 *
 * **`failed` rather than `skipped`**, even though nothing said the build is bad: the
 * operator has to know to go and look at that machine, and `skipped` is this module's
 * word for "settled without being moved, and nothing failed". The reason is in the
 * member's own `message` so the table says *why* it failed rather than implying the
 * build did.
 *
 * **No halt**, because silence is not evidence about the build. A machine nobody can
 * reach has said nothing whatever about the build it was asked to move to, and
 * stopping the fleet over it would turn one dead laptop into a stalled rollout —
 * observed on 2026-10-08, when a machine reported `applied`, released its session and
 * never reconnected, and ten minutes later the rollout stood the rest of the fleet
 * down. With no halt the pass's own `advanceWaves` takes the next wave immediately.
 * What one give-up does not say, a run of them across hosts does: that is the brake
 * {@link MAX_CONSECUTIVE_FAILED_HOSTS} puts on the fleet, decided over the member list
 * rather than here.
 *
 * **`returnToPool` is unconditional**, for both scopes — the one place
 * `rolloutReleasesFailedMembers` does not apply, and deliberately so. That rule keeps
 * *your own machine that answered badly* drained for you to inspect; a machine that
 * never answered is being released precisely because the rollout has stopped waiting
 * for it, so leaving it drained is exactly the stranding this is here to end, and it
 * is also what keeps a machine that comes back late from being drained for ever — it
 * is already in the pool by the time it reconnects. `returnToPool`'s own two guards
 * are untouched: an operator's own drain is still never undone, and a machine another
 * rollout holds is still left to that rollout.
 *
 * `requestId` is withdrawn where the member still carries one: without that,
 * `resendPendingWorkerUpdateToWorker` hands the machine the very request the rollout
 * gave up on the moment it reconnects *and* is back in the pool. A member abandoned
 * out of `verifying` has already answered, so it has nothing to withdraw.
 */
function abandonVerdict(message: string, now: Date, requestId: string | null): MemberVerdict {
	return {
		patch: { state: 'failed', message, settledAt: now },
		returnToPool: true,
		...(requestId ? { withdrawRequest: requestId } : {}),
	};
}

/** The message recorded for a member whose machine had no live session when its turn came. */
const OFFLINE_MESSAGE =
	'the machine was offline when its turn came, so the rollout passed over it without ' +
	'draining or asking it — start the fleet update again once it is back';

/**
 * Pass over a member whose machine holds no live session when the rollout reaches it
 * (issue #1071): settle it **`skipped`** and move on to a connected machine.
 *
 * **`skipped` rather than `failed`**: nothing was asked and nothing failed — the
 * machine simply was not there to ask. Signalling it anyway is what left a member
 * with no fencing token to compare against, and what let that machine's ordinary
 * old-build reconnect read as a come-back (observed 2026-10-08).
 *
 * **It does not count toward {@link MAX_CONSECUTIVE_FAILED_HOSTS}**, because
 * {@link consecutiveFailedHosts} already leaves `skipped` alone — and rightly: an
 * offline machine says nothing about the build. Counting it would let one machine
 * running several daemons, all offline, halt a rollout before any healthy machine was
 * reached.
 *
 * **`returnToPool: true`** is a no-op for a never-drained `queued` member, because
 * {@link AdvancePass.returnToPool} checks `drainedByRollout`; for a member this
 * rollout already drained, it puts the machine back. **No `withdrawRequest`**: nothing
 * was recorded, so there is nothing to withdraw.
 */
function passOverOfflineVerdict(now: Date): MemberVerdict {
	return {
		patch: { state: 'skipped', message: OFFLINE_MESSAGE, settledAt: now },
		returnToPool: true,
	};
}

/** The message recorded for a member whose machine was already on the target when the rollout reached it. */
const ALREADY_CURRENT_MESSAGE =
	'already on the rollout’s target build, so the rollout left it in the dispatch pool ' +
	'without draining or asking it';

/**
 * Leave a queued member whose machine already declares the target commit exactly where
 * it is (issue #1146): settle it **`current`** and never drain or signal it. Asking it
 * anyway would take a machine that needs nothing out of the pool for as long as its
 * in-flight phases run, only for it to answer `already-current`.
 *
 * Only ever applied to a `queued` member, so there is nothing to return to the pool and
 * no request to withdraw. "Already on the target" is {@link buildIsOnTarget}'s `true`
 * and nothing weaker: a machine with no declared build, or a branch or tag target, is
 * left queued and goes through the ordinary path, where its own report settles it.
 */
function alreadyCurrentVerdict(now: Date): MemberVerdict {
	return { patch: { state: 'current', message: ALREADY_CURRENT_MESSAGE, settledAt: now } };
}

/** The message recorded for a member whose machine another session asked again. */
const SUPERSEDED_MESSAGE =
	'another request replaced this rollout’s, so there was nothing left to verify here';

/** What the control plane knows about a machine's reachability, read once per member. */
interface MemberSilence {
	/** Whether the machine holds a live session right now. */
	live: boolean;
	/** When it was last heard from, or `undefined` if it has never connected. */
	lastSeenAt: Date | undefined;
}

/**
 * Give up on a signalled member whose machine has gone quiet, or `undefined` while
 * there is still reason to wait (see {@link ABANDON_AFTER_MS}).
 *
 * Both halves are required and neither is sufficient. A machine that holds a session
 * is answerable however long its apply is taking, so a live one is never settled here —
 * which is what makes this a **silence window and not a bound on how long an apply may
 * take**: the apply happens inside `signalled` (fetch, `npm ci`, build; the daemon
 * reports only once it is done), and a wall-clock bound on the state would be a guess
 * at its duration where disconnection is a fact. A machine that is merely offline may
 * have been offline for seconds — the daemon exits and reconnects as a matter of
 * course — so how long it has been silent is what decides it, measured from the last
 * heartbeat and falling back to the instant it was signalled for a machine that never
 * connected at all.
 *
 * Before issue #1024 this state had no bound at all, which for an owner-scoped rollout
 * was survivable — the stranded machine is your own and `swarm workers undrain` is
 * yours to run — and stopped being so once an administrator could drain a machine
 * belonging to somebody who never asked. What it settles *to* is
 * {@link abandonVerdict}, which is where the `failed`, the release and the absent halt
 * are all explained.
 */
function decideSilence(
	member: WorkerUpdateRolloutMember,
	now: Date,
	silence: MemberSilence,
): MemberVerdict | undefined {
	if (silence.live) return undefined;
	const since = silence.lastSeenAt ?? member.signalledAt ?? now;
	if (now.getTime() - since.getTime() <= ABANDON_AFTER_MS) return undefined;
	return abandonVerdict(SILENT_MESSAGE, now, member.requestId);
}

/**
 * What a signalled member's own `workers` row says became of it, or `undefined`
 * while the machine has not answered yet.
 *
 * A row still waiting on the exact request this member was signalled with is the
 * machine not having answered. A row that has moved off it — another session
 * re-targeted the machine, or asked it again — leaves *this* rollout nothing to
 * verify, and nothing has said the build is bad, so the member is skipped rather
 * than failed and the rollout carries on.
 */
function decideSettlement(
	member: WorkerUpdateRolloutMember,
	worker: Worker,
	target: string,
	now: Date,
	releasesFailedMembers: boolean,
	silence: MemberSilence,
): MemberVerdict | undefined {
	const update = worker.update;
	if (update?.requestId && update.requestId === member.requestId) {
		return decideSilence(member, now, silence);
	}
	if (!update || update.requestId || update.target !== target || !update.status) {
		return {
			patch: { state: 'skipped', message: SUPERSEDED_MESSAGE, settledAt: now },
			returnToPool: true,
		};
	}
	return decideReportedOutcome(worker, update.status, update.message, now, releasesFailedMembers);
}

/**
 * What one reported outcome means for the member that reported it — the one place
 * the vocabulary is turned into a member state, shared by the machine that answered
 * this rollout's own request and the one that had already answered for this same build
 * before the rollout reached it.
 *
 * `applied` and `adopted` are deliberately **not** settled: the machine has done the
 * work (or a peer on it has, and this daemon is restarting onto the result — issue
 * #973), but a build only counts once a daemon running it has come back, which is the
 * next step's question. Which of the two it was makes no difference here, so the test
 * asks the vocabulary rather than naming them. `already-current` settles at once,
 * because nothing was installed and nothing restarted, so there is nothing to wait for.
 *
 * `failed` halts: the build did not survive the move on this machine. `refused` and
 * `declined` settle the member just as badly but **do not halt** — they are that
 * machine's own trouble (a failed fetch, a dirty install root, a busy peer), and the
 * next machine has every chance of taking the build; a refusal no machine can get past
 * is caught by the per-host brake instead ({@link consecutiveFailedHosts}).
 *
 * `releasesFailedMembers` is the rollout's scope, already answered
 * (`rolloutReleasesFailedMembers`, issue #1024) — the one fact that makes the two
 * badly-answered verdicts below differ between an owner-scoped rollout and an
 * installation-wide one.
 */
function decideReportedOutcome(
	worker: Worker,
	outcome: WorkerUpdateStatus | null,
	message: string | null,
	now: Date,
	releasesFailedMembers: boolean,
): MemberVerdict {
	if (outcome && isRestartingUpdateStatus(outcome)) {
		return { patch: { state: 'verifying', outcome, message } };
	}
	if (outcome && isHaltingUpdateStatus(outcome)) {
		return {
			patch: { state: 'failed', outcome, message, settledAt: now },
			returnToPool: releasesFailedMembers,
			halt: `worker '${worker.displayName}' reported ${outcome}${message ? `: ${message}` : ''}`,
		};
	}
	if (outcome && isMachineLocalUpdateStatus(outcome)) {
		return {
			patch: { state: 'failed', outcome, message, settledAt: now },
			returnToPool: releasesFailedMembers,
		};
	}
	// `already-current` — the install root was on the target and the daemon reporting it
	// was already running that build, so nothing moved and nothing restarted — or an
	// outcome vocabulary this build has never heard of: the machine answered for this
	// build and nothing in the answer said it went badly.
	return { patch: { state: 'done', outcome, message, settledAt: now }, returnToPool: true };
}

/**
 * Whether a machine that applied has come back **on the new build**, which is two
 * facts rather than one, or `undefined` while it is still inside its window.
 *
 * A lease **taken after the machine reported** (`worker_sessions.acquired_at` later
 * than `workers.update_reported_at`, issue #1071) is the "a new daemon process took
 * the lease" signal and answers *came back*. Any earlier lease proves nothing, either
 * way: the daemon that reported is still holding its own session at that instant —
 * it reports, then releases, then exits — and a machine whose router connection
 * dropped reconnects on its old build before it has even received the request
 * (observed 2026-10-08, when exactly that reconnect was read as "came back on the
 * build it started from" and halted a fleet). Both instants are `new Date()` in the
 * router process — `recordWorkerUpdateReport` on the delivery route, `acquireLease` on
 * the stream handshake — which is what makes comparing them sound. When the row has
 * lost the report (another session re-asked the machine), the anchor falls back to
 * `signalledAt`, as the window does. The fencing token recorded at signal stays as a
 * cross-check wherever there is one: signal precedes report and every acquire bumps
 * the token, so it is implied by the timestamp, never a substitute for it. A session
 * with no `acquiredAt` (acquired before the column existed) is never proof — the
 * verdict waits for an acquire that stamps one.
 *
 * Coming back does not answer *on the new build*: a machine that returned
 * itself to its last known good build (issue #934) also comes back with a bumped
 * token, and calling that a success would let a rollout march a whole fleet through a
 * build none of them end up running. So the commit the machine declares at handshake
 * (issue #918) has to have moved as well — and where that cannot be answered (no
 * build declared on one side or the other) the lease stands alone, rather than a
 * member being failed over a fact nobody recorded. "Moved" is the test, not
 * `buildIsOnTarget`: a `dirty` or non-prefix-matching build still counts as back. The
 * machine's worker-update run is decided by this same test (`decideRunComeBack`,
 * `./worker-update-come-back.ts`, issue #1510), so the two never disagree on one machine.
 *
 * Silence past {@link ABANDON_AFTER_MS} is the third verdict, and it has to be: a
 * machine that cannot start says nothing at all, so waiting for it to speak would wait
 * forever. It gives up on that one machine and carries on ({@link abandonVerdict}) —
 * it does not halt, because silence names no cause and the machine may equally have
 * been unplugged.
 */
function decideComeBack(
	member: WorkerUpdateRolloutMember,
	worker: Worker,
	session: WorkerSession | undefined,
	target: string,
	now: Date,
	releasesFailedMembers: boolean,
): MemberVerdict | undefined {
	// The window is measured from the instant the machine said `applied`, which is
	// after its own bounded fetch/install/build, so none of that time is counted
	// against it — and only a lease taken after that same instant is a come-back.
	// `signalledAt` is the fallback for a member whose row no longer carries the
	// report (another session asked it again).
	const appliedAt = worker.update?.reportedAt ?? member.signalledAt ?? now;
	const tookLeaseAfterReport =
		session !== undefined &&
		session.acquiredAt !== null &&
		session.acquiredAt.getTime() > appliedAt.getTime() &&
		(member.fencingTokenAtSignal === null || session.fencingToken > member.fencingTokenAtSignal);
	const buildMoved =
		member.buildCommitAtSignal === null || !worker.build
			? undefined
			: worker.build.commit !== member.buildCommitAtSignal;

	if (tookLeaseAfterReport && buildMoved !== false) {
		return { patch: { state: 'done', settledAt: now }, returnToPool: true };
	}
	if (tookLeaseAfterReport) {
		return {
			patch: {
				state: 'failed',
				message: `came back still on ${member.buildCommitAtSignal}, the build it was asked to move off`,
				settledAt: now,
			},
			returnToPool: releasesFailedMembers,
			halt:
				`worker '${worker.displayName}' applied '${target}' and then came back on ` +
				`${member.buildCommitAtSignal} — the build it started from — so it did not stay on the new one`,
		};
	}
	if (now.getTime() - appliedAt.getTime() <= ABANDON_AFTER_MS) return undefined;
	// Nothing to withdraw: this machine answered, so its request is already settled on
	// its own row — the member reached `verifying` by reading that answer. Its run is
	// still waiting on the same come-back, so the give-up is carried to it (issue #1510).
	const verdict = abandonVerdict(NEVER_CAME_BACK_MESSAGE, now, null);
	return member.requestId ? { ...verdict, giveUpRun: member.requestId } : verdict;
}

/**
 * On how many different hosts the rollout has seen machines fail in a row, reading the
 * member rows in the order the rollout reaches them (issue #1064).
 *
 * A non-halting failure — a machine given up on, or one that refused for reasons of its
 * own — adds its host to the run; a member that came back on the new build (`done`)
 * resets it, because that build demonstrably starts, so the earlier failures were about
 * those machines rather than about the build; a member settled without being moved
 * (`skipped`, or `current` — already on the target, issue #1146) — and one not settled
 * yet — says nothing about the build and leaves the run alone. That includes a machine
 * passed over for being offline when its turn came ({@link passOverOfflineVerdict},
 * issue #1071): it was never asked, so it is no part of a run.
 *
 * **Distinct hosts, not members** ({@link MAX_CONSECUTIVE_FAILED_HOSTS}): several
 * daemons on one host share its network, its credentials and its install root, so the
 * same trouble fails each of them, and that is one piece of evidence rather than
 * several. A worker that declared no `hostname` is its own host. A member whose worker
 * row has gone is keyed by its id the same way.
 *
 * Every `failed` member is counted, the halting ones included: a halting verdict halts
 * on the spot, so in a rollout still in progress it can never be among the members
 * counted here, and once halted the brake is not consulted.
 */
function consecutiveFailedHosts(
	members: WorkerUpdateRolloutMember[],
	workers: ReadonlyMap<string, Worker>,
): number {
	const hosts = new Set<string>();
	for (const member of [...members].sort((a, b) => a.position - b.position)) {
		if (member.state === 'failed') {
			hosts.add(workers.get(member.workerId)?.hostname ?? `worker:${member.workerId}`);
		} else if (member.state === 'done') {
			hosts.clear();
		}
	}
	return hosts.size;
}

/**
 * One advance, as a small state machine over a working copy of the member list.
 *
 * A class rather than a chain of functions because every step reads and writes the
 * same three things — the members as they stand *now*, whether the rollout has
 * halted, and the machines behind them — and threading that triple through seven free
 * functions would say less than it costs. The *rules* are the free functions above;
 * what is left here is reading the world, applying them, and writing.
 */
class AdvancePass {
	private readonly members: WorkerUpdateRolloutMember[];
	private status: WorkerUpdateRollout['status'];
	private haltReason: string | null;
	private workers = new Map<string, Worker>();
	private readonly now = new Date();
	/**
	 * Whether a member that settles `failed` goes back in the dispatch pool — the one
	 * thing the rollout's scope decides (issue #1024). Taken off the row rather than
	 * passed in, so every caller of an advance answers it the same way and a rollout
	 * cannot be advanced under a scope it was not started with.
	 */
	private readonly releasesFailedMembers: boolean;

	constructor(
		private readonly rollout: WorkerUpdateRollout,
		members: WorkerUpdateRolloutMember[],
		private readonly write: RolloutWriter,
	) {
		this.members = members.map((member) => ({ ...member }));
		this.status = rollout.status;
		this.haltReason = rollout.haltReason;
		this.releasesFailedMembers = rolloutReleasesFailedMembers(rollout.scope);
	}

	async run(): Promise<void> {
		this.workers = await resolveWorkers(this.members);
		await this.settleSignalled();
		await this.verifyApplied();
		await this.brakeOnRepeatedFailures();
		await this.standDownUncommitted();
		await this.settleAlreadyCurrent();
		await this.advanceWaves();
		await this.completeIfSettled();
	}

	view(): RolloutView {
		return {
			rollout: { ...this.rollout, status: this.status, haltReason: this.haltReason },
			members: this.members.map((member) => withLabel(member, this.workers)),
		};
	}

	/**
	 * Step 1 — read each signalled member's answer off its own `workers` row, and give
	 * up on the ones whose machines have stopped answering at all.
	 *
	 * The two session reads are made for every signalled member rather than only for
	 * one that looks stuck, because "has it gone quiet" cannot be answered from the
	 * member row: the retained session is the only record of when the machine was last
	 * heard from. They are the same two indexed lookups `verifyApplied` already makes
	 * per member next door.
	 */
	private async settleSignalled(): Promise<void> {
		for (const member of this.members) {
			if (member.state !== 'signalled') continue;
			const worker = this.workers.get(member.workerId);
			if (!worker) continue;
			const [live, retained] = await Promise.all([
				getLiveSessionForWorker(member.workerId),
				getRetainedSessionForWorker(member.workerId),
			]);
			const verdict = decideSettlement(
				member,
				worker,
				this.rollout.target,
				this.now,
				this.releasesFailedMembers,
				{ live: live !== undefined, lastSeenAt: retained?.lastHeartbeatAt },
			);
			if (verdict) await this.apply(member, verdict);
		}
	}

	/** Step 2 — decide whether each machine that applied has come back on the new build. */
	private async verifyApplied(): Promise<void> {
		for (const member of this.members) {
			if (member.state !== 'verifying') continue;
			const worker = this.workers.get(member.workerId);
			if (!worker) continue;
			const session = await getLiveSessionForWorker(member.workerId);
			const verdict = decideComeBack(
				member,
				worker,
				session,
				this.rollout.target,
				this.now,
				this.releasesFailedMembers,
			);
			if (verdict) await this.apply(member, verdict);
		}
	}

	/**
	 * Step 3 — halt once machines on {@link MAX_CONSECUTIVE_FAILED_HOSTS} different hosts
	 * have failed in a row ({@link consecutiveFailedHosts}).
	 *
	 * Here rather than inside the verdict that failed the last of them, because the
	 * run is a fact about the member list and not about one member, and the list is only
	 * whole once both settling steps have been applied. Before the stand-down, so a halt
	 * reached on this pass stands the rest of the fleet down on this same pass. Decided
	 * from the working copy alone — which {@link apply} keeps in step with the rows — so
	 * re-running an advance re-reaches the same verdict, and {@link halt} keeps the first
	 * reason if one was already given.
	 */
	private async brakeOnRepeatedFailures(): Promise<void> {
		if (this.status !== 'in_progress') return;
		const run = consecutiveFailedHosts(this.members, this.workers);
		if (run < MAX_CONSECUTIVE_FAILED_HOSTS) return;
		await this.halt(
			`machines on ${run} different hosts in a row refused the update or were given up on ` +
				'without one coming back on the new build — treat the build as unable to start',
		);
	}

	/**
	 * Step 5 — once halted, settle every machine the rollout has not committed to.
	 *
	 * A `queued` member was never drained, so this only records that it will not be
	 * reached; a `draining` one was taken out of the pool for a wave that will now
	 * never be signalled, so it is put back. Members that *are* committed — signalled
	 * or verifying — are deliberately left alone: they are mid-flight, their answer is
	 * still worth recording, and later advances go on settling them even though the
	 * rollout as a whole has stopped.
	 *
	 * Idempotent, and run on every halted advance rather than only on the one that
	 * halted, so a member drained by a pass that then failed part-way is still stood
	 * down.
	 */
	private async standDownUncommitted(): Promise<void> {
		if (this.status !== 'halted') return;
		for (const member of this.members) {
			if (member.state !== 'queued' && member.state !== 'draining') continue;
			await this.apply(member, {
				patch: {
					state: 'skipped',
					message: 'the rollout halted before this machine was asked to move',
					settledAt: this.now,
				},
				returnToPool: true,
			});
		}
	}

	/**
	 * Step 6 — settle every queued member whose machine already declares the target
	 * commit, without draining or signalling it ({@link alreadyCurrentVerdict}).
	 *
	 * All of them up front rather than as each one's wave comes up, so the very first
	 * readout already shows the whole fleet considered; and on every pass, so a machine
	 * that reached the target some other way before its turn is left alone too. Before
	 * connectivity on purpose: a machine already on the target needs nothing, so it is
	 * `current` whether or not it is online. Read off the pass's own worker snapshot, so
	 * it costs no query.
	 */
	private async settleAlreadyCurrent(): Promise<void> {
		if (this.status !== 'in_progress') return;
		for (const member of this.members) {
			if (member.state !== 'queued') continue;
			const worker = this.workers.get(member.workerId);
			if (!worker || buildIsOnTarget(worker.build, this.rollout.target) !== true) continue;
			await this.apply(member, alreadyCurrentVerdict(this.now));
		}
	}

	/**
	 * Step 7 — take waves for as long as this pass can keep taking them.
	 *
	 * **A wave that settles without ever being signalled must not cost a tick.** Some
	 * members are decided the instant they are asked and never involve the machine at
	 * all: `no-project` and `unsupervised` settle inside {@link recordSignal}, a
	 * deregistered machine settles inside {@link reassertDrain}, a machine offline when
	 * its turn came is passed over inside {@link takeNextWave} or {@link signal}, and an
	 * `answered` one is read straight off its own row. None of those produces an update report or a
	 * handshake, so before this loop the only thing that could reach the member behind
	 * them was `ROLLOUT_ADVANCE_TICK_MS` — a full minute of nothing, for a decision
	 * that needed no machine to answer. Measured on a twelve-machine installation on
	 * 2026-09-18: six such members turned 44 seconds of real work into a 325-second
	 * rollout, 279 of which was the tick.
	 *
	 * **The wave bound is untouched, and that is what makes looping safe.** The loop
	 * stops the instant anything is in flight, and {@link takeNextWave} is still the
	 * one place that decides a wave may be taken — it refuses queued members while any
	 * member is committed. So "at most `waveSize` machines out of the pool at once"
	 * holds exactly as before; what changes is only that a pass no longer *ends*
	 * because a wave evaporated. A member left `draining` because its machine is
	 * mid-phase is committed too, so the rule that draining never interrupts a run is
	 * unchanged: the loop stops there and the next advance picks it up.
	 *
	 * Termination is bounded twice over. Every iteration that returns `true` settled
	 * at least one member that was `queued` when the pass began (an offline pass-over
	 * included), and nothing inside a
	 * pass ever returns a member to `queued`, so the queue strictly shrinks; the
	 * counter is the belt to that braces, and costs one comparison.
	 */
	private async advanceWaves(): Promise<void> {
		for (let waves = 0; waves <= this.members.length; waves += 1) {
			if (!(await this.advanceWave())) return;
		}
	}

	/**
	 * One wave. Answers whether another may follow it in this same pass — which is
	 * true only when it left nothing in flight, the condition {@link advanceWaves}
	 * explains.
	 */
	private async advanceWave(): Promise<boolean> {
		if (this.status !== 'in_progress') return false;
		const draining = await this.takeNextWave();
		if (draining.length === 0) return false;
		const drained = await this.reassertDrain(draining);
		const idle = await this.idleAmong(draining, drained);
		if (idle.length > 0) await this.signal(idle, drained);
		// Read after the wave rather than from its own members: `signal` can halt the
		// rollout, and a member can settle in any of three places above.
		if (this.status !== 'in_progress') return false;
		return !this.members.some((member) => isCommittedMemberState(member.state));
	}

	/**
	 * The members this pass will try to signal: whatever is already draining, plus the
	 * next `waveSize` queued machines that are **connected** — but the queued ones **only
	 * when nothing at all is in flight**. A queued machine with no live session is passed
	 * over on the spot ({@link passOverOfflineVerdict}, issue #1071) without being
	 * drained, and does not take up a place in the wave. That is what bounds how much of the fleet is out of the pool at
	 * any instant, and what makes "verified before the next wave moves" true rather
	 * than hoped for.
	 *
	 * The transition it makes is **written**, not only staged: `drainedByRollout` is
	 * decided here and nowhere else, and the advance that later settles a member is a
	 * different pass reading the row back, so leaving the decision in memory would lose
	 * it — and with it every successfully updated machine's way back into the pool.
	 */
	private async takeNextWave(): Promise<WorkerUpdateRolloutMember[]> {
		// "In flight" is the wave the rollout has actually committed to — a `queued`
		// member is neither settled nor in flight, it is simply not reached yet, so it
		// must not count as a reason to hold the next wave back.
		const inFlight = this.members.filter((member) => isCommittedMemberState(member.state));
		const draining = inFlight.filter((member) => member.state === 'draining');
		if (inFlight.length > 0) return draining;
		// Walked rather than sliced, so a member passed over as offline does not use up a
		// slot: the rollout moves on to the next connected machine instead of taking a
		// wave that comes back empty and ends the pass with connected members still queued.
		for (const member of this.members) {
			if (draining.length >= this.rollout.waveSize) break;
			if (member.state !== 'queued') continue;
			const worker = this.workers.get(member.workerId);
			if (!worker) continue;
			// "Connected" is the live lease — the one definition the fan-out, the rosters
			// and the dispatch gate read — never the router's in-process stream map, which
			// is empty when an advance runs in the API server.
			if ((await getLiveSessionForWorker(member.workerId)) === undefined) {
				await this.apply(member, passOverOfflineVerdict(this.now));
				continue;
			}
			// `drainedByRollout` is decided once, here, from the snapshot taken before this
			// pass drained anything: only a machine the rollout took out of the pool is put
			// back into it afterwards. Once this pass has drained it, the same question can
			// never be asked again — the machine is draining now because *this* rollout
			// drained it — so the answer has to be durable from the instant it is reached.
			await this.apply(member, {
				patch: {
					state: 'draining',
					drainedByRollout: await this.ownsTheDrain(member.workerId, worker),
				},
			});
			draining.push(member);
		}
		return draining;
	}

	/**
	 * Whether the drain this member is about to take over is the rollout's to give
	 * back — the durable answer `drainedByRollout` records.
	 *
	 * A machine still in the pool is plainly the rollout's own to drain and to return.
	 * A machine already drained is the operator's, *unless* another rollout is holding
	 * it (issue #1023): since a halted rollout goes on settling its committed members,
	 * the operator's replacement rollout routinely takes a machine the halted one still
	 * has drained. The drain is then handed **on** rather than dropped — the older
	 * rollout stops short of undraining it in {@link returnToPool}, and this rollout
	 * records that putting it back is now its job. Without the hand-off the machine
	 * would be stranded out of the pool by whichever rollout settles last, which is
	 * precisely the stranding issue #1023 exists to end.
	 */
	private async ownsTheDrain(workerId: string, worker: Worker): Promise<boolean> {
		if (worker.drainingSince === null) return true;
		const held = await findRolloutHoldElsewhere(workerId, this.rollout.id);
		return held?.drainedByRollout === true;
	}

	/**
	 * Re-assert the rollout's drain over every member of the wave and return the rows
	 * as they now stand.
	 *
	 * Done on every pass rather than only when a member is first taken, for three
	 * reasons at once: the write is idempotent (`coalesce` keeps the instant the first
	 * drain recorded), it returns the row *after* this pass's own drain — which is what
	 * the fan-out's eligibility check reads, so handing it the pre-drain snapshot would
	 * have it report every machine this rollout just drained as `in-pool` — and it puts
	 * back a machine another session undrained while its wave was in flight.
	 */
	private async reassertDrain(draining: WorkerUpdateRolloutMember[]): Promise<Map<string, Worker>> {
		const drained = new Map<string, Worker>();
		for (const member of draining) {
			const worker = await setWorkerDraining(member.workerId, true);
			if (!worker) {
				// Deregistered between the member read and this write; the row is on its way out
				// through the FK cascade, so there is nothing to move and nothing to halt over.
				await this.apply(member, {
					patch: {
						state: 'skipped',
						message: 'the machine was deregistered while the rollout held it',
						settledAt: this.now,
					},
				});
				continue;
			}
			drained.set(member.workerId, worker);
			this.workers.set(member.workerId, worker);
		}
		return drained;
	}

	/**
	 * The wave's members that have gone idle. Only those are signalled: the daemon
	 * waits for its in-flight phases before it applies anything, so asking one
	 * mid-phase would only leave it waiting with a request outstanding — it stays
	 * `draining` and is asked on a later advance instead, which is how draining never
	 * interrupts a run. The run state is read from the run lifecycle, exactly as
	 * `workers.remove` and `setDraining` read it.
	 */
	private async idleAmong(
		draining: WorkerUpdateRolloutMember[],
		drained: Map<string, Worker>,
	): Promise<WorkerUpdateRolloutMember[]> {
		const idle: WorkerUpdateRolloutMember[] = [];
		for (const member of draining) {
			if (!drained.has(member.workerId)) continue;
			const runState = await deriveWorkerRunState(member.workerId);
			if (!runState.busy) idle.push(member);
		}
		return idle;
	}

	/**
	 * Ask the idle members through phase 1's fan-out, and record what it made of each.
	 *
	 * A member whose machine has dropped its session since it was drained is passed over
	 * here rather than asked ({@link passOverOfflineVerdict}, issue #1071), and its
	 * machine goes back in the pool — the same rule {@link takeNextWave} applies before
	 * draining, for a machine that went away while its wave waited to go idle.
	 */
	private async signal(
		idle: WorkerUpdateRolloutMember[],
		drained: Map<string, Worker>,
	): Promise<void> {
		// Read before the fan-out, never after: these are the facts the come-back verdict
		// is reached against, and by the time the machine has been asked they are already
		// the facts of a machine on its way out. The token is therefore always a live
		// session's, bar a machine that drops between this read and the fan-out's own.
		const atSignal = new Map<string, MemberPatch>();
		const connected: WorkerUpdateRolloutMember[] = [];
		for (const member of idle) {
			const session = await getLiveSessionForWorker(member.workerId);
			if (!session) {
				await this.apply(member, passOverOfflineVerdict(this.now));
				continue;
			}
			atSignal.set(member.workerId, {
				fencingTokenAtSignal: session.fencingToken,
				buildCommitAtSignal: drained.get(member.workerId)?.build?.commit ?? null,
			});
			connected.push(member);
		}
		if (connected.length === 0) return;

		const entries = await fanOutWorkerUpdate(
			connected.map((member) => drained.get(member.workerId) as Worker),
			this.rollout.target,
			// The operator who started the rollout, not whoever's tick is advancing it
			// (issue #922): a rollout advances itself off reports, reconnects and a
			// periodic sweep, so "who asked" is the row's own `requested_by_user_id` and
			// never the caller of this pass.
			this.rollout.requestedByUserId,
		);
		for (const entry of entries) {
			const member = this.members.find((candidate) => candidate.workerId === entry.workerId);
			if (member) await this.recordSignal(member, entry, atSignal.get(entry.workerId));
		}
	}

	/**
	 * Record what the fan-out made of one machine.
	 *
	 * `requested` and `queued-offline` both recorded a request, and `already-asked`
	 * left one standing for this same build, so all three leave the member waiting on
	 * an answer — the difference between them is only whether a push is on its way,
	 * which the machine's own report settles either way. Since issue #1071 `queued-offline`
	 * is reachable only when the machine drops between this pass's session read and the
	 * fan-out's own: {@link signal} passes over a member with no live session rather than
	 * asking it. Such a member still records `signalled` with the token it had, and the
	 * come-back's post-report lease rule ({@link decideComeBack}) is what keeps its later
	 * old-build reconnect from counting. `answered` is a machine that
	 * had already reported for this exact build before the rollout reached it, so its
	 * outcome is read straight away rather than waited for; it has no signal-time
	 * baseline, so if it applied, its come-back verdict falls back to the lease alone.
	 * `in-pool` is a machine another session returned to the dispatch pool between this
	 * pass's drain and the fan-out's write: nothing was recorded, so the member stays
	 * draining and is asked again on the next advance.
	 *
	 * `no-project` (issue #971) settles `skipped` instead, and deliberately does not
	 * copy `in-pool`'s early return: that one leaves the member waiting on purpose,
	 * because `reassertDrain` drains every member before the fan-out and so makes
	 * `in-pool` all but unreachable here. A machine enrolled in no project *is*
	 * reachable, and nothing about advancing the rollout would ever change its answer —
	 * so a waiting member would hold the wave open forever. Settled with `settledAt`,
	 * it is one `completeIfSettled` can finish past.
	 *
	 * `unsupervised` (issue #997) settles the same way, for word-for-word the same
	 * reason: a machine that declared no supervisor will start its daemon again is
	 * reachable here, and nothing about advancing the rollout would ever change that
	 * answer either — only reinstalling the daemon under launchd or systemd would, and
	 * that is the machine owner's own doing, off this rollout's timeline. It settles
	 * *well*, not badly: a machine that would not come back is not a bad build, so it
	 * must not halt the wave for everybody else, and it goes back in the pool the
	 * rollout borrowed it from.
	 */
	private async recordSignal(
		member: WorkerUpdateRolloutMember,
		entry: { disposition: string; update: Worker['update'] },
		atSignal: MemberPatch | undefined,
	): Promise<void> {
		if (entry.disposition === 'in-pool') return;
		if (entry.disposition === 'no-project') {
			await this.apply(member, {
				patch: {
					state: 'skipped',
					message: 'the machine is enrolled in no project',
					settledAt: this.now,
				},
				returnToPool: true,
			});
			return;
		}
		if (entry.disposition === 'unsupervised') {
			await this.apply(member, {
				patch: {
					state: 'skipped',
					message:
						'the machine is not under a process supervisor, so it would not come back from an update',
					settledAt: this.now,
				},
				returnToPool: true,
			});
			return;
		}
		const worker = this.workers.get(member.workerId);
		if (entry.disposition === 'answered' && worker) {
			const verdict = decideReportedOutcome(
				worker,
				entry.update?.status ?? null,
				entry.update?.message ?? null,
				this.now,
				this.releasesFailedMembers,
			);
			await this.apply(member, {
				...verdict,
				patch: { ...verdict.patch, signalledAt: this.now },
			});
			return;
		}
		await this.apply(member, {
			patch: {
				state: 'signalled',
				requestId: entry.update?.requestId ?? null,
				outcome: null,
				message: null,
				signalledAt: this.now,
				fencingTokenAtSignal: atSignal?.fencingTokenAtSignal ?? null,
				buildCommitAtSignal: atSignal?.buildCommitAtSignal ?? null,
			},
		});
	}

	/** Step 8 — a rollout still in progress with nothing left unsettled is finished. */
	private async completeIfSettled(): Promise<void> {
		if (this.status !== 'in_progress') return;
		if (this.members.some((member) => !isSettledMemberState(member.state))) return;
		this.status = 'completed';
		this.haltReason = null;
		await this.write.setStatus('completed');
	}

	/**
	 * Apply one verdict: move the working copy on so later steps in this same pass see
	 * the new state, write the same patch to the row so the *next* pass does too, then
	 * the pool return and the halt it implies.
	 *
	 * Every member transition goes through here — there is no staging-only path — which
	 * is what makes "each step is decided from durable state" true of a member taken
	 * into a wave by one advance and settled by another.
	 */
	private async apply(member: WorkerUpdateRolloutMember, verdict: MemberVerdict): Promise<void> {
		Object.assign(member, verdict.patch);
		await this.write.setMember(member.workerId, verdict.patch);
		// Before the pool return, deliberately: the hazard being closed is a machine that
		// is back in the pool *and* still holds an outstanding request, so the window
		// where both are true is kept shut rather than merely short. A request the
		// machine answered in the same instant is left alone by the write's own guard.
		if (verdict.withdrawRequest) {
			await withdrawWorkerUpdateRequest(member.workerId, verdict.withdrawRequest);
		}
		if (verdict.giveUpRun) {
			await settleWorkerUpdateComeBack(
				{ requestId: verdict.giveUpRun },
				{ outcome: 'never-came-back', error: neverCameBackRunError(this.rollout.target) },
			);
		}
		if (verdict.returnToPool) await this.returnToPool(member);
		if (verdict.halt) await this.halt(verdict.halt);
	}

	/**
	 * Step 4 — put a machine back in the dispatch pool, but only one this rollout took
	 * out of it. A machine the operator had drained for their own reasons keeps their
	 * drain: the rollout borrowed it, it did not create it.
	 *
	 * Reached for every member that settles **well** — `done` or `skipped` (a `current`
	 * one was never drained, so it never asks) — for every
	 * member the rollout **gave up on** ({@link abandonVerdict}, issue #1064), and, in
	 * an **owner-scoped** rollout, deliberately never for one whose machine *answered*
	 * and settled `failed`: a machine that said it could not take the build, or came
	 * back on the build it was asked to leave, is exactly the machine an operator needs
	 * to look at before it is given work again, so it stays out of the pool until they
	 * run `swarm workers undrain` themselves. That is verbatim what issue #933's
	 * single-machine form already leaves them to do. A machine that said *nothing* is
	 * released instead — the rollout stopped waiting for it, so holding its drain open
	 * would strand it.
	 *
	 * **An installation-scoped rollout returns an answered `failed` member too** (issue
	 * #1024, {@link rolloutReleasesFailedMembers}), which is the one behaviour the two
	 * scopes differ on. The machine it drained belongs to somebody who never asked for
	 * the rollout, so leaving it drained would be a standing administrative drain over
	 * another owner's machine — what issue #919 refused by keeping `setDraining`
	 * owner-only. The verdicts say so rather than this method: the two answered `failed`
	 * verdicts carry `returnToPool: releasesFailedMembers` and the abandoned one carries
	 * `true`, so what is left here is unchanged.
	 *
	 * **Not while another rollout holds the machine** (issue #1023). A halted rollout
	 * goes on settling the members it had committed to, so it is routinely still
	 * holding a machine the operator's replacement rollout has already drained,
	 * signalled and is waiting on — and its member then settles `skipped`, because the
	 * machine's `workers.update` row carries the *newer* rollout's request id, which is
	 * exactly the settlement that would hand a machine mid-update back to the
	 * dispatcher. The newer rollout cannot repair that: it re-asserts its drain over
	 * `draining` members only, and by then its member is `signalled` or `verifying`.
	 * So the drain is left to whoever now holds it, which {@link ownsTheDrain} has
	 * already made that rollout's own to give back. The two together are what keeps
	 * "at most `waveSize` machines are out of the pool, and each is verified before the
	 * next wave moves" true across two overlapping rollouts.
	 */
	private async returnToPool(member: WorkerUpdateRolloutMember): Promise<void> {
		if (!member.drainedByRollout) return;
		const held = await findRolloutHoldElsewhere(member.workerId, this.rollout.id);
		if (held) return;
		const worker = await setWorkerDraining(member.workerId, false);
		if (worker) this.workers.set(member.workerId, worker);
	}

	/** Stop the rollout, keeping the first reason — the one that actually stopped it. */
	private async halt(reason: string): Promise<void> {
		if (this.status !== 'in_progress') return;
		this.status = 'halted';
		this.haltReason = reason;
		await this.write.setStatus('halted', reason);
	}
}

/** The machines behind a member list, keyed by id; unknown ids are simply absent. */
async function resolveWorkers(members: WorkerUpdateRolloutMember[]): Promise<Map<string, Worker>> {
	const workers = await getWorkers(members.map((member) => member.workerId));
	return new Map(workers.map((worker) => [worker.id, worker]));
}

/**
 * Label a member with its machine's display name and its owner's id. A member whose
 * `workers` row has gone is named by its id rather than by an invented label — the
 * row is on its way out through the FK cascade, and calling it anything else would
 * read as a machine — and its owner is reported `null` for the same reason.
 */
function withLabel(
	member: WorkerUpdateRolloutMember,
	workers: Map<string, Worker>,
): RolloutMemberView {
	const worker = workers.get(member.workerId);
	return {
		...member,
		displayName: worker?.displayName ?? member.workerId,
		ownerUserId: worker?.ownerUserId ?? null,
		abandoned: isAbandoned(member),
	};
}

/**
 * Whether a member was settled by {@link abandonVerdict}. Read off the message it
 * wrote rather than a column of its own: the two messages are this module's own
 * constants and nothing else writes either, so they already are the durable record of
 * a give-up — and a member settled before issue #1064, under messages this build no
 * longer writes, reads as answered, which is what those were.
 */
function isAbandoned(member: WorkerUpdateRolloutMember): boolean {
	return member.state === 'failed' && ABANDON_MESSAGES.has(member.message ?? '');
}

function hasUniqueViolationCode(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code: unknown }).code === '23505'
	);
}

/**
 * drizzle-orm wraps every node-postgres query error in a `DrizzleQueryError`, which
 * has no top-level `code` — the original pg error is on `.cause`. Check both,
 * exactly like `routers/workers.ts` and `routers/projects.ts`.
 */
function isUniqueViolation(error: unknown): boolean {
	return (
		hasUniqueViolationCode(error) || (error instanceof Error && hasUniqueViolationCode(error.cause))
	);
}
