import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { getDb } from '../../../src/db/client.js';
import { createUser } from '../../../src/db/repositories/usersRepository.js';
import {
	CLI_LOGIN_RECHECK_MS,
	listActiveWorkerCliLoggedOut,
	recordWorkerCliLoggedOut,
	releaseWorkerCliLoggedOut,
} from '../../../src/db/repositories/workerCliLoginRequiredRepository.js';
import { createWorker, removeWorker } from '../../../src/db/repositories/workersRepository.js';
import { workerCliLoginRequired } from '../../../src/db/schema/workerCliLoginRequired.js';
import { truncateAll } from '../helpers/db.js';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const TEN_MINUTES_LATER = new Date(NOW.getTime() + 10 * 60 * 1000);
const PAST_THE_BACKSTOP = new Date(NOW.getTime() + CLI_LOGIN_RECHECK_MS + 60 * 1000);
const DISPATCH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/**
 * Issue #1500's storage half: a logged-out CLI is a fact about a **pair**, a refresh
 * keeps the outage's start, and the coded backstop makes a lapsed row invisible.
 */
describe.skipIf(!process.env.SWARM_TEST_DB_AVAILABLE)(
	'workerCliLoginRequiredRepository (integration)',
	() => {
		let workerId: string;
		let otherWorkerId: string;

		async function rowFor(id: string) {
			const [row] = await getDb()
				.select()
				.from(workerCliLoginRequired)
				.where(eq(workerCliLoginRequired.workerId, id));
			return row;
		}

		beforeEach(async () => {
			await truncateAll();
			const ada = await createUser({ identifier: 'ada@example.com', displayName: 'Ada' });
			workerId = (
				await createWorker({
					ownerUserId: ada.id,
					displayName: 'mbp-2',
					capabilities: ['claude', 'codex'],
					credentialHash: 'hash-1',
				})
			).id;
			otherWorkerId = (
				await createWorker({
					ownerUserId: ada.id,
					displayName: 'mini',
					capabilities: ['claude'],
					credentialHash: 'hash-2',
				})
			).id;
		});

		it('creates a row with the backstop recheck and reads it back as live', async () => {
			const result = await recordWorkerCliLoggedOut({
				workerId,
				cli: 'claude',
				observedAt: NOW,
				detail: 'exited with code 1 (authentication failed)',
				dispatchId: DISPATCH,
			});

			expect(result).toEqual({ created: true });
			const row = await rowFor(workerId);
			expect(row).toMatchObject({
				cli: 'claude',
				observedAt: NOW,
				lastObservedAt: NOW,
				recheckAt: new Date(NOW.getTime() + CLI_LOGIN_RECHECK_MS),
				detail: 'exited with code 1 (authentication failed)',
				dispatchId: DISPATCH,
			});
			expect(await listActiveWorkerCliLoggedOut([workerId], NOW)).toEqual(
				new Map([[workerId, new Set(['claude'])]]),
			);
		});

		it('refreshes a live row without restarting the outage', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });

			const result = await recordWorkerCliLoggedOut({
				workerId,
				cli: 'claude',
				observedAt: TEN_MINUTES_LATER,
				detail: 'newer headline',
			});

			expect(result).toEqual({ created: false });
			expect(await rowFor(workerId)).toMatchObject({
				observedAt: NOW,
				lastObservedAt: TEN_MINUTES_LATER,
				recheckAt: new Date(TEN_MINUTES_LATER.getTime() + CLI_LOGIN_RECHECK_MS),
				detail: 'newer headline',
			});
		});

		// The backstop lapsed, so the gate stopped seeing it: a new observation is a new outage.
		it('treats a row whose backstop had lapsed as a new outage', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });

			const result = await recordWorkerCliLoggedOut({
				workerId,
				cli: 'claude',
				observedAt: PAST_THE_BACKSTOP,
			});

			expect(result).toEqual({ created: true });
			expect(await rowFor(workerId)).toMatchObject({ observedAt: PAST_THE_BACKSTOP });
		});

		it('does not return a row whose backstop has passed', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });

			expect(await listActiveWorkerCliLoggedOut([workerId], PAST_THE_BACKSTOP)).toEqual(new Map());
		});

		it('reads every worker’s CLIs in one batch, keyed on the pair', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });
			await recordWorkerCliLoggedOut({ workerId, cli: 'codex', observedAt: NOW });
			await recordWorkerCliLoggedOut({ workerId: otherWorkerId, cli: 'claude', observedAt: NOW });

			const live = await listActiveWorkerCliLoggedOut([workerId, otherWorkerId], NOW);

			expect(live.get(workerId)).toEqual(new Set(['claude', 'codex']));
			expect(live.get(otherWorkerId)).toEqual(new Set(['claude']));
			expect(await listActiveWorkerCliLoggedOut([], NOW)).toEqual(new Map());
		});

		// Issue #1501: the worker's login check is the primary release.
		it('releases a row the login check started after, leaving the worker’s other CLIs', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });
			await recordWorkerCliLoggedOut({ workerId, cli: 'codex', observedAt: NOW });

			const released = await releaseWorkerCliLoggedOut({
				workerId,
				cli: 'claude',
				checkedAt: TEN_MINUTES_LATER,
			});

			expect(released).toBe(true);
			expect(await listActiveWorkerCliLoggedOut([workerId], NOW)).toEqual(
				new Map([[workerId, new Set(['codex'])]]),
			);
		});

		it('keeps a row observed at or after the check started', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: TEN_MINUTES_LATER });

			expect(await releaseWorkerCliLoggedOut({ workerId, cli: 'claude', checkedAt: NOW })).toBe(
				false,
			);
			expect(
				await releaseWorkerCliLoggedOut({ workerId, cli: 'claude', checkedAt: TEN_MINUTES_LATER }),
			).toBe(false);
			expect(await rowFor(workerId)).toMatchObject({ lastObservedAt: TEN_MINUTES_LATER });
		});

		it('never releases another worker’s row', async () => {
			await recordWorkerCliLoggedOut({ workerId: otherWorkerId, cli: 'claude', observedAt: NOW });

			expect(
				await releaseWorkerCliLoggedOut({ workerId, cli: 'claude', checkedAt: TEN_MINUTES_LATER }),
			).toBe(false);
			expect(await rowFor(otherWorkerId)).toBeDefined();
		});

		it('cascades a deregistered worker’s rows away with it', async () => {
			await recordWorkerCliLoggedOut({ workerId, cli: 'claude', observedAt: NOW });

			await removeWorker(workerId);

			expect(await rowFor(workerId)).toBeUndefined();
		});
	},
);
