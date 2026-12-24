import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm';

import type { AgentCli } from '../../harness/agent-cli.js';
import { getDb } from '../client.js';
import { dispatches } from '../schema/dispatches.js';
import { workerCliLoginRequired } from '../schema/workerCliLoginRequired.js';

/**
 * How long one observed logged-out CLI keeps its `(worker, CLI)` pair out of
 * routing before a real run may re-test the login (issue #1500) — the coded
 * backstop. Since issue #1501 the worker's own login check
 * ({@link releaseWorkerCliLoggedOut}) is the primary release, within minutes of the
 * operator logging back in; the backstop covers a CLI that cannot be checked (no
 * verified status command, an older binary, a daemon on a build without the
 * reporter). An hour bounds the cost of a login that came back unnoticed to one hour
 * of routing elsewhere, and the cost of one that did not to one wasted run per hour.
 */
export const CLI_LOGIN_RECHECK_MS = 60 * 60 * 1000;

/**
 * One **live** logged-out CLI as an operator surface reads it (issue #1503): which
 * CLI, when the outage started, when it was last seen again, and the headline of
 * the run that last recorded it. The read-model sibling of the gate's
 * `workerId → Set<cli>` map, exactly as `WorkerCliRateLimit` is for cool-downs.
 *
 * `projectId` is the project of the dispatch whose run recorded it, or `null` when
 * that dispatch was never recorded or is gone. It exists so a scoped reader can
 * withhold `detail` — a run headline naming that project's phase and task or pull
 * request — from a viewer outside the project; it is not wire data.
 */
export interface WorkerCliLoggedOut {
	workerId: string;
	cli: AgentCli;
	observedAt: Date;
	lastObservedAt: Date;
	detail: string | null;
	projectId: string | null;
}

/**
 * Record that one `(worker, CLI)` pair is logged out (issue #1500).
 *
 * A refresh of a **live** row keeps its `observed_at` — the start of the outage —
 * and moves `last_observed_at` and `recheck_at` forward, replacing `detail` and
 * `dispatch_id` with the newest run's. A row whose backstop had already lapsed is
 * a *new* outage, so it restarts `observed_at` too: the lapsed record was invisible
 * to the gate, and the CLI has just proved it is still (or again) logged out.
 *
 * `created` is true for a new row and for a lapsed one, which is what lets the
 * caller warn once per outage rather than once per run. It is decided by the
 * upsert itself — the returned `observed_at` is this observation's exactly when
 * the row was (re)started — so two concurrent observations cannot both claim it.
 */
export async function recordWorkerCliLoggedOut(input: {
	workerId: string;
	cli: AgentCli;
	observedAt: Date;
	detail?: string;
	dispatchId?: string;
}): Promise<{ created: boolean }> {
	const recheckAt = new Date(input.observedAt.getTime() + CLI_LOGIN_RECHECK_MS);
	const detail = input.detail ?? null;
	const dispatchId = input.dispatchId ?? null;
	const [row] = await getDb()
		.insert(workerCliLoginRequired)
		.values({
			workerId: input.workerId,
			cli: input.cli,
			observedAt: input.observedAt,
			lastObservedAt: input.observedAt,
			recheckAt,
			detail,
			dispatchId,
			updatedAt: new Date(),
		})
		.onConflictDoUpdate({
			target: [workerCliLoginRequired.workerId, workerCliLoginRequired.cli],
			set: {
				observedAt: sql`CASE WHEN ${workerCliLoginRequired.recheckAt} <= excluded.observed_at THEN excluded.observed_at ELSE ${workerCliLoginRequired.observedAt} END`,
				lastObservedAt: input.observedAt,
				recheckAt,
				detail,
				dispatchId,
				updatedAt: new Date(),
			},
		})
		.returning({ observedAt: workerCliLoginRequired.observedAt });
	return { created: row !== undefined && row.observedAt.getTime() === input.observedAt.getTime() };
}

/**
 * Every **live** logged-out CLI (`recheck_at > asOf`) held by the given workers, as
 * `workerId → Set<cli>` — the shape the dispatch gate's per-candidate lookup wants,
 * resolved in one batched query rather than one per worker.
 *
 * A lapsed row is simply not returned, which is what makes the backstop work with
 * no sweeper. An empty `workerIds` answers an empty map without touching the
 * database (`inArray` on `[]` is a footgun).
 */
export async function listActiveWorkerCliLoggedOut(
	workerIds: string[],
	asOf: Date = new Date(),
): Promise<Map<string, Set<AgentCli>>> {
	const byWorker = new Map<string, Set<AgentCli>>();
	if (workerIds.length === 0) return byWorker;
	const rows = await getDb()
		.select({ workerId: workerCliLoginRequired.workerId, cli: workerCliLoginRequired.cli })
		.from(workerCliLoginRequired)
		.where(
			and(
				inArray(workerCliLoginRequired.workerId, workerIds),
				gt(workerCliLoginRequired.recheckAt, asOf),
			),
		);
	for (const row of rows) {
		const clis = byWorker.get(row.workerId) ?? new Set<AgentCli>();
		clis.add(row.cli as AgentCli);
		byWorker.set(row.workerId, clis);
	}
	return byWorker;
}

/**
 * The same **live** logged-out CLIs as {@link listActiveWorkerCliLoggedOut}, as
 * whole rows grouped by worker (issue #1503) — the Workers screen's read, copied
 * from `listActiveCliRateLimitsForWorkers` for the same reasons: the roster asks
 * for a whole fleet at once, so one batched query rather than an N+1 on a screen
 * that polls, and rows ordered by CLI so a rendered list is stable between polls.
 *
 * The same backstop filter applies — a lapsed row is not returned — and an empty
 * `workerIds` answers an empty map without touching the database. Each record
 * carries its recording dispatch's `projectId` (left-joined, so a missing or
 * never-recorded dispatch reads as `null` rather than dropping the row).
 */
export async function listActiveCliLoggedOutForWorkers(
	workerIds: string[],
	asOf: Date = new Date(),
): Promise<Map<string, WorkerCliLoggedOut[]>> {
	const byWorker = new Map<string, WorkerCliLoggedOut[]>();
	if (workerIds.length === 0) return byWorker;
	const rows = await getDb()
		.select({
			workerId: workerCliLoginRequired.workerId,
			cli: workerCliLoginRequired.cli,
			observedAt: workerCliLoginRequired.observedAt,
			lastObservedAt: workerCliLoginRequired.lastObservedAt,
			detail: workerCliLoginRequired.detail,
			projectId: dispatches.projectId,
		})
		.from(workerCliLoginRequired)
		.leftJoin(dispatches, eq(dispatches.id, workerCliLoginRequired.dispatchId))
		.where(
			and(
				inArray(workerCliLoginRequired.workerId, workerIds),
				gt(workerCliLoginRequired.recheckAt, asOf),
			),
		)
		.orderBy(asc(workerCliLoginRequired.cli));
	for (const row of rows) {
		const records = byWorker.get(row.workerId) ?? [];
		records.push({
			workerId: row.workerId,
			cli: row.cli as AgentCli,
			observedAt: row.observedAt,
			lastObservedAt: row.lastObservedAt,
			detail: row.detail,
			projectId: row.projectId ?? null,
		});
		byWorker.set(row.workerId, records);
	}
	return byWorker;
}

/**
 * Release one `(worker, CLI)` logged-out record because the worker's own login
 * check found the CLI logged in (issue #1501). Returns whether a row was deleted.
 *
 * Conditional on `last_observed_at < checkedAt`, where `checkedAt` is when the
 * check **started**: a check that began before a fresh `auth` failure was observed
 * cannot erase it, and the next check — which starts after it — decides instead.
 * Keyed on the authenticated worker, so no worker can release another's record.
 * Whether the row is live or past its backstop does not matter: either way the CLI
 * is logged in now.
 */
export async function releaseWorkerCliLoggedOut(input: {
	workerId: string;
	cli: AgentCli;
	checkedAt: Date;
}): Promise<boolean> {
	const deleted = await getDb()
		.delete(workerCliLoginRequired)
		.where(
			and(
				eq(workerCliLoginRequired.workerId, input.workerId),
				eq(workerCliLoginRequired.cli, input.cli),
				lt(workerCliLoginRequired.lastObservedAt, input.checkedAt),
			),
		)
		.returning({ cli: workerCliLoginRequired.cli });
	return deleted.length > 0;
}
