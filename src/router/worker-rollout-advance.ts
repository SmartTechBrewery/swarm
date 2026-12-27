/**
 * Advance a fleet rollout with **nobody watching** (issue #941) — the trigger half
 * of the state machine phase 2 built, and deliberately nothing but triggers.
 *
 * Phase 2 made `swarm workers update --all <ref>` a rollout an operator advances by
 * re-running the command; this module hooks the very same `advanceRollout`
 * (`../api/worker-update-rollout.ts`) onto the events the control plane already
 * sees, so the command is genuinely one operator action rather than one to re-run
 * until the fleet has moved. **Every rule stays over there** — the wave bound, the
 * come-back verdict, the halt and the undrain are phase 2's and are only *triggered*
 * here — so nothing in this file decides anything about a rollout beyond *when* it
 * is advanced.
 *
 * Three triggers, which between them cover every way a rollout can move on:
 *
 * - **A machine's update report** lands on `POST /worker/delivery/update-report`
 *   (`./worker-delivery.ts`). That is the answer step 1 of the advance reads off the
 *   `workers` row, so the report arriving is exactly the moment the answer became
 *   readable.
 * - **A machine's handshake** opens a `/worker/stream` socket (`./worker-transport.ts`).
 *   A reconnect is the event the come-back verdict waits for: by the time the socket
 *   opens the daemon has already acquired its fenced lease and declared the build it
 *   is running, which are the two facts that verdict is reached against.
 * - **A periodic tick**, here, for the two moves no event announces: a machine that
 *   applied and never came back (silence is the verdict, and silence sends nothing),
 *   and a wave whose members were still running a phase at the last advance, since
 *   a machine going idle is not something the control plane is told.
 *
 * The two per-machine triggers resolve rollouts through the machine's **owner**, which
 * since issue #1024 is no longer enough on its own: an installation-wide rollout names
 * machines whose owner never started anything, so it is looked up beside the owner's
 * (`findAdvanceableInstallationRollout`). The tick needs no such addition — it is
 * scope-blind already (`listAdvanceableRollouts`).
 *
 * All three select an **advanceable** rollout since issue #1023 — every `in_progress`
 * one, plus a `halted` one that still holds an unsettled member. A halt does not stop
 * the members the rollout had already committed to: the policy leaves them to settle
 * on later advances and returns each well-settled one to the dispatch pool, and until
 * these reads were widened there were no later advances, so those machines stayed
 * drained with nothing but a manual `swarm workers undrain` to put them back. Nothing
 * about the halt itself changes — it is still terminal, a member whose machine answered
 * badly still stays drained in an owner-scoped rollout, and the rollout is never
 * promoted back to `in_progress`.
 *
 * Both per-machine triggers are **fire-and-forget and caught**, on exactly the
 * contract `resendPendingWorkerUpdateToWorker` already keeps on the socket-open path
 * (`./worker-update-dispatch.ts`): they return `void`, so a report route and a
 * handshake stay synchronous, and every failure is logged rather than raised — a
 * rollout must never be able to fail a machine's report or refuse its connection.
 *
 * Nothing here serializes the triggers against each other, because the rollout row's
 * own `FOR UPDATE` lock already does (`advanceUnderRolloutLock`): two hooks firing at
 * the same instant take it in turn, and the second decides against the state the
 * first left behind, so a wave cannot be drained or signalled twice. That lock was
 * written for this phase — phase 2 had one caller.
 *
 * The tick carries one more job since issue #1284, and it is a *start* rather than an
 * advance: once the process has been up long enough for its fleet to reconnect, it
 * asks whether to roll the fleet onto the control plane's own version
 * (`followInstallationVersionIfDue`, `../api/worker-follow-installation.ts`). It rides
 * this timer because it is the control plane's rollout timer, and every rule about it
 * lives in that module, exactly as every rule about advancing lives in the policy.
 *
 * Since issue #1510 the same three triggers also settle **worker-update runs** on the
 * machine coming back (`../api/worker-update-come-back.ts`): a run whose machine
 * reported `applied` stays running until then, and that question is the rollout's
 * come-back question asked of one request — so the handshake confirms it, and the tick
 * gives up on a machine that never returned, whether or not any rollout named it.
 *
 * It lives in `src/router/` rather than beside the policy it drives, for the reason
 * `./worker-update-dispatch.ts` already gives: this is the process that holds worker
 * sockets and serves the delivery routes, so it is where the events are — and it
 * already runs migrations and hosts the control plane's other timers
 * (`./dispatcher.ts`), so it is where a control-plane timer belongs too.
 */

import { followInstallationVersionIfDue } from '../api/worker-follow-installation.js';
import {
	confirmWorkerUpdateComeBack,
	giveUpOnSilentWorkerUpdates,
} from '../api/worker-update-come-back.js';
import { advanceRollout } from '../api/worker-update-rollout.js';
import {
	findAdvanceableInstallationRollout,
	listAdvanceableRollouts,
	listAdvanceableRolloutsForOwner,
} from '../db/repositories/workerUpdateRolloutsRepository.js';
import { getWorker } from '../identity/worker-service.js';
import type { WorkerUpdateRollout } from '../identity/worker-update-rollout.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/**
 * How often every rollout still in flight is advanced with nobody watching.
 *
 * A minute, because of what the tick is actually *for*. Both per-machine triggers
 * below fire the instant their event happens, so the tick is not how a rollout
 * normally moves — it exists for the two moves no event announces: a machine that
 * stopped answering, which the advance gives up on once `ABANDON_AFTER_MS` (two
 * minutes) has passed and then carries straight on with the rest of the fleet, and a
 * wave whose members were still mid-phase when they were drained, which the advance
 * signals as soon as they go idle.
 *
 * The tick is therefore what *decides* an abandon, and the two numbers compose:
 * the rollout commits to waiting two minutes, the decision lands on the next tick, so
 * an operator sees the give-up between two and three minutes after the machine's last
 * word. Shortening the tick is a separate cadence question that applies to every
 * verdict in the module, and is deliberately left alone (issue #1064) — against a
 * phase that runs for many minutes a minute is still the shortest wait worth having.
 *
 * Seconds would buy nothing and cost a locked transaction per rollout per tick;
 * longer would add its own latency to every wave whose machines were busy, which is
 * the ordinary case on a fleet that is actually working. Coded rather than
 * configurable, like `ABANDON_AFTER_MS` and `MAX_FAILED_STARTS` before it: there is no
 * installation for which another number is right, and one more knob would only be a
 * way to stall a rollout by accident.
 */
export const ROLLOUT_ADVANCE_TICK_MS = 60_000;

/**
 * Advance the rollouts the machine `workerId` belongs to, if its operator has any an
 * advance can still move. Returns whether at least one was advanced; `false` covers
 * "no such machine" and "its operator has no rollout still owed an answer", neither
 * of which is an error — most machines, most of the time, are in neither.
 *
 * The rollouts are resolved through the machine's **owner** rather than through the
 * member rows: a machine has exactly one owner, so the owner's advanceable rollouts
 * are the ones this machine can be in, found by an indexed lookup instead of a scan
 * over every member row ever written. The one case the two answers differ is a
 * machine enrolled after a rollout started, which is not a member — and advancing on
 * its event is still right, since an advance only ever reads the rollout's own
 * durable state and a spare trigger is a no-op.
 *
 * A **list** rather than a lookup since issue #1023: an owner still has at most one
 * `in_progress` rollout (the partial unique index decides that), but a halted one
 * that never settled its in-flight members is advanceable too, and the halted rows
 * are exempt from that index, so there can be more than one.
 *
 * And **two lookups** since issue #1024: the owner read can never find an
 * installation-wide rollout over a machine whose owner started nothing themselves —
 * its `requested_by_user_id` is the administrator's — so the single advanceable
 * installation-wide rollout is asked for beside it. Still two indexed lookups and
 * still no `worker_id` scan over member rows. Both may answer with the same row when
 * the machine's owner *is* that administrator, so the ids are de-duplicated: advancing
 * twice would be a no-op, but it would also take the rollout's lock twice for nothing.
 */
export async function advanceRolloutForWorker(workerId: string): Promise<boolean> {
	const worker = await getWorker(workerId);
	if (!worker) return false;
	const owned = await listAdvanceableRolloutsForOwner(worker.ownerUserId);
	const installation = await findAdvanceableInstallationRollout();
	const rollouts =
		installation && !owned.some((rollout) => rollout.id === installation.id)
			? [...owned, installation]
			: owned;

	let advanced = false;
	for (const rollout of rollouts) {
		// Each rollout is advanced on its own, exactly as the sweep below does it: the
		// list is ordered oldest first, so a halted rollout that keeps failing to
		// advance would otherwise cost the owner's *live* rollout every one of its
		// event-driven advances and leave it waiting on the tick instead.
		try {
			const view = await advanceRollout(rollout.id);
			logger.info('fleet update: advanced a rollout on a worker event', {
				workerId,
				rolloutId: rollout.id,
				target: rollout.target,
				status: view?.rollout.status ?? rollout.status,
			});
			advanced ||= view !== undefined;
		} catch (err) {
			logger.warn('fleet update: advancing a rollout on a worker event failed — continuing', {
				workerId,
				rolloutId: rollout.id,
				error: describeError(err),
			});
		}
	}
	return advanced;
}

/**
 * Advance this machine's rollout, in the background.
 *
 * The fire-and-forget wrapper the event hooks are wired to — `void` out, every
 * failure caught and logged — so neither an update report nor a handshake can be
 * failed by a rollout. A missed advance costs latency and nothing else: the next
 * event, or the tick below, re-decides the whole thing from durable state. And it
 * costs it to the one rollout that missed it — the loop above catches per rollout,
 * so this outer catch is left only whatever failed before the list was read.
 *
 * It settles this machine's worker-update runs on the same event, and independently
 * of the rollout (issue #1510): a run requested for this machine alone has no rollout
 * to be advanced, and a rollout failing must not keep a run from completing.
 */
export function advanceWorkerRollout(workerId: string): void {
	void confirmWorkerUpdateComeBack(workerId).catch((err) => {
		logger.warn('worker update: could not settle this worker’s update runs on its return', {
			workerId,
			error: describeError(err),
		});
	});
	void advanceRolloutForWorker(workerId).catch((err) => {
		logger.warn('fleet update: could not advance the rollout this worker belongs to', {
			workerId,
			error: describeError(err),
		});
	});
}

/**
 * One sweep: advance every rollout an advance can still move — those in progress,
 * plus a halted one that still owes its committed members an answer (issue #1023).
 * That second half is the one where a stranded drain would otherwise be permanent:
 * no event is guaranteed for a member the halt left `draining`, and a machine the
 * rollout took out of the pool has no other way back than settling well.
 *
 * The extra work it buys is bounded and ends by itself — one locked transaction per
 * such rollout per minute, and a halted rollout drops out of the read the moment its
 * last unsettled member settles.
 *
 * Best-effort throughout, on `recoverUnreviewedPullRequests`'s posture
 * (`../dispatch/unreviewed-pr-recovery.ts`): one rollout's failure is logged and the
 * sweep carries on, and this never throws — an unhandled rejection out of a bare
 * `setInterval` callback would take the router down.
 */
export async function advanceRolloutsInProgress(): Promise<void> {
	let rollouts: WorkerUpdateRollout[];
	try {
		rollouts = await listAdvanceableRollouts();
	} catch (err) {
		logger.error('fleet update: could not read the rollouts still in flight (continuing)', {
			error: describeError(err),
		});
		return;
	}
	for (const rollout of rollouts) {
		try {
			await advanceRollout(rollout.id);
		} catch (err) {
			logger.warn('fleet update: advancing a rollout failed — continuing the sweep', {
				rolloutId: rollout.id,
				error: describeError(err),
			});
		}
	}
}

/**
 * Start the periodic advance and return the handle that stops it. Started with the
 * router process and closed with it (`./index.ts`), exactly like
 * `subscribeWorkerUpdateDispatch`.
 *
 * One sweep at a time: a sweep that outruns the interval would only queue a second
 * set of callers behind the same row locks, so a tick arriving while one is still
 * running is skipped rather than stacked. Each sweep advances first and then decides
 * whether to follow the installation version (issue #1284), under the same guard, so
 * the decision reads the rollouts this tick has just moved. In between it gives up on
 * the worker-update runs whose machine never came back (issue #1510) — after the
 * advance, so a rollout that gives up on the same machine this tick carries its own
 * verdict to the run first. The timer is `unref`'d like the
 * dispatcher's own intervals, so it never by itself keeps the process alive.
 */
export function startRolloutAdvanceTicker(): { close: () => void } {
	const startedAt = Date.now();
	let sweeping = false;
	const timer = setInterval(() => {
		if (sweeping) return;
		sweeping = true;
		void advanceRolloutsInProgress()
			.then(() => giveUpOnSilentWorkerUpdates())
			.then(() => followInstallationVersionIfDue(startedAt))
			.finally(() => {
				sweeping = false;
			});
	}, ROLLOUT_ADVANCE_TICK_MS);
	timer.unref();
	return { close: () => clearInterval(timer) };
}
