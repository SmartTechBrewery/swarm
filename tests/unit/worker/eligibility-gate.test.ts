import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTarget } from '@/config/schema.js';
import type { AgentCli } from '@/harness/agent-cli.js';
import type { ResolvedAssignee } from '@/identity/assignee-resolver.js';
import type { SwarmUser } from '@/identity/schema.js';
import { DEFAULT_WORKER_SUPPORTED_PHASES, type Worker } from '@/identity/worker.js';
import type { WorkerEnrollment } from '@/identity/worker-enrollment.js';
import type { WorkerDispatchCandidate } from '@/identity/worker-enrollment-service.js';
import type { PMProvider, WorkItem } from '@/pm/types.js';
import { SUPPORTED_DB_FREE_PHASES } from '@/transport/assignment-execution.js';
import { ALL_TRIGGER_PHASES } from '@/triggers/types.js';

// The gate's two DB-backed collaborators are mocked at their module boundary
// (ai/TESTING.md): the project's enrolled workers and the assignee → SWARM user
// link. Everything else in the gate is pure policy, which is what these assert.
const listProjectDispatchCandidates = vi.fn<
	(projectId: string) => Promise<WorkerDispatchCandidate[]>
>(async () => []);
vi.mock('@/identity/worker-enrollment-service.js', () => ({
	listProjectDispatchCandidates: (projectId: string) => listProjectDispatchCandidates(projectId),
}));

const resolveAssignedUser = vi.fn<
	(workItem: Pick<WorkItem, 'assignees'>, provider: string) => Promise<ResolvedAssignee | undefined>
>(async () => undefined);
vi.mock('@/identity/assignee-resolver.js', () => ({
	resolveAssignedUser: (workItem: Pick<WorkItem, 'assignees'>, provider: string) =>
		resolveAssignedUser(workItem, provider),
}));

import {
	DISPATCH_INELIGIBILITY_REASONS,
	type DispatchGateInput,
	type DispatchIneligibilityReason,
	evaluateDispatchEligibility,
	isAffinityGatedPhase,
	isAvailabilityRefusal,
	preservedWorkerLostTransportExpiredMessage,
	type RunnableDispatchDemand,
} from '@/worker/eligibility-gate.js';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

/** The task's repository — the scoped project's own entry (issues #684, #714). */
const REPOSITORY = 'smarttechbrewery/swarm';
/** A second repository of the same project, held by a different machine. */
const OTHER_REPOSITORY = 'smarttechbrewery/dashboard';

/** The PM provider seam the gate reads — only these two fields. */
const PM = { type: 'github-projects', supportsAssignees: true } as Pick<
	PMProvider,
	'type' | 'supportsAssignees'
>;

function makeCandidate(
	id: string,
	overrides: {
		ownerUserId?: string;
		capabilities?: Worker['capabilities'];
		supportedPhases?: Worker['supportedPhases'];
		repositories?: Worker['repositories'];
		drainingSince?: Worker['drainingSince'];
		enrollment?: Partial<WorkerEnrollment>;
		connected?: boolean;
		activeRuns?: number;
		/** Live CLI cool-downs (issue #981) — empty unless a case is about one. */
		rateLimitedClis?: ReadonlyMap<AgentCli, Date>;
		/** Live logged-out CLIs (issue #1500) — empty unless a case is about one. */
		loggedOutClis?: ReadonlySet<AgentCli>;
		/** The owner's privilege on the project (issue #1419) — a project admin unless a case says otherwise. */
		ownerPrivilege?: WorkerDispatchCandidate['ownerPrivilege'];
	} = {},
): WorkerDispatchCandidate {
	return {
		worker: {
			id,
			ownerUserId: overrides.ownerUserId ?? ALICE,
			displayName: `worker-${id}`,
			capabilities: overrides.capabilities ?? ['claude'],
			// No declaration (issue #783), so the probe is the effective set.
			probedCapabilities: overrides.capabilities ?? ['claude'],
			declaredCapabilities: null,
			supportedPhases: overrides.supportedPhases ?? [...DEFAULT_WORKER_SUPPORTED_PHASES],
			// A single-repository project, which is the regression bar for every case in this
			// file that says nothing about repositories: the declared checkout always is the
			// task's, so the #714 check is satisfied rather than merely skipped.
			repositories: overrides.repositories ?? [REPOSITORY],
			hostname: null,
			// In the pool (issue #919) for every case that says nothing about draining.
			drainingSince: overrides.drainingSince ?? null,
			update: null,
			version: null,
			worktreeSweep: null,
			build: null,
			supervision: 'unknown',
			createdAt: new Date('2026-01-01T00:00:00Z'),
			updatedAt: new Date('2026-01-01T00:00:00Z'),
		},
		enrollment: {
			id: `enr-${id}`,
			workerId: id,
			projectId: 'swarm',
			status: 'active',
			allowedClis: overrides.capabilities ?? ['claude'],
			allowedPhases: [...ALL_TRIGGER_PHASES],
			concurrencyAllocation: 1,
			// The gate reads the project's worker order as the *candidate list's* order
			// (issue #750) — `listProjectDispatchCandidates` has already applied it — so
			// the stored position is irrelevant here and every candidate carries the same.
			orderIndex: 0,
			lastDispatchedAt: null,
			sharingConsent: true,
			createdAt: new Date('2026-01-01T00:00:00Z'),
			updatedAt: new Date('2026-01-01T00:00:00Z'),
			...overrides.enrollment,
		},
		availability: {
			connected: overrides.connected ?? true,
			activeRuns: overrides.activeRuns ?? 0,
		},
		// Cooling on nothing (issue #981), which is what every case that says nothing
		// about a usage limit assumes.
		rateLimitedClis: overrides.rateLimitedClis ?? new Map(),
		// Logged in everywhere (issue #1500), likewise.
		loggedOutClis: overrides.loggedOutClis ?? new Set(),
		ownerPrivilege: overrides.ownerPrivilege ?? 'projectAdmin',
	};
}

function assignedTo(userId: string, handle = 'octocat'): ResolvedAssignee {
	return {
		user: { id: userId, identifier: handle, displayName: handle } as SwarmUser,
		assignee: { handle },
	};
}

const ASSIGNED_ITEM: Pick<WorkItem, 'assignees'> = { assignees: [{ handle: 'octocat' }] };

function gateInput(overrides: Partial<DispatchGateInput> = {}): DispatchGateInput {
	return {
		projectId: 'swarm',
		repository: REPOSITORY,
		targets: [{}] satisfies AgentTarget[],
		phaseDefaultCli: 'claude',
		phase: 'implementation',
		...overrides,
	};
}

/** A DB-free remote daemon: every phase it can run — all six, since issue #536. */
const DB_FREE_PHASES: Worker['supportedPhases'] = [...SUPPORTED_DB_FREE_PHASES];

/**
 * What a DB-free daemon built **before** issue #536 declares — the five phases that
 * ran without a database back when `planning` needed one. Nothing in production
 * narrows this set on purpose any more, but the machine-declaration gate exists
 * precisely for version skew (a worker row is re-declared only when that daemon
 * reconnects), so the #467/#469 policy composition is pinned against this fixture
 * rather than against whatever `SUPPORTED_DB_FREE_PHASES` happens to hold.
 */
const LEGACY_DB_FREE_PHASES: Worker['supportedPhases'] = [
	'respond-to-ci',
	'resolve-conflicts',
	'implementation',
	'review',
	'respond-to-review',
];

// Issue #469. Stated as its own contract because the set is a policy decision, not
// an implementation detail: which phases route to their assignee's own machine.
describe('isAffinityGatedPhase', () => {
	it('gates implementation, the phase that writes source on the owner’s machine', () => {
		expect(isAffinityGatedPhase('implementation')).toBe(true);
	});

	it('does not gate planning, which belongs to no particular machine', () => {
		expect(isAffinityGatedPhase('planning')).toBe(false);
	});

	it('does not gate the PR-driven phases, which carry no assignee', () => {
		for (const phase of [
			'review',
			'respond-to-review',
			'respond-to-ci',
			'resolve-conflicts',
		] as const) {
			expect(isAffinityGatedPhase(phase)).toBe(false);
		}
	});

	it('gates planning too when the project requires an assignee (issue #1165)', () => {
		expect(isAffinityGatedPhase('planning', true)).toBe(true);
		expect(isAffinityGatedPhase('implementation', true)).toBe(true);
		for (const phase of [
			'review',
			'respond-to-review',
			'respond-to-ci',
			'resolve-conflicts',
		] as const) {
			expect(isAffinityGatedPhase(phase, true)).toBe(false);
		}
	});
});

// Issue #607. The classification the dispatch row records, asserted over the whole
// refusal vocabulary: which waits clear by themselves and which need a human. Stated
// as two explicit lists so a reason added to the union fails *here* as well as at the
// type level, rather than being silently absorbed into whichever bucket it defaults to.
describe('isAvailabilityRefusal', () => {
	/** Every structural check passed; the machine is busy, offline, or the pinned one. */
	const AVAILABILITY: readonly DispatchIneligibilityReason[] = [
		'worker-unavailable',
		'assignee-worker-unavailable',
		'preserved-worker-unavailable',
		// Issue #981: the record carries the instant its limit is expected back and
		// lapses there by itself, so time alone really does clear this — unlike
		// `worker-draining` below, which a human reverses.
		'cli-rate-limited',
		// Issue #1500: the record releases itself, and another machine connecting can
		// clear the aggregate — so a reconnect should wake the row.
		'cli-logged-out',
		// Issue #1419: aggregates over the roster that a qualifying machine enrolling,
		// connecting or freeing a slot clears.
		'admin-owned-worker-required',
		'instance-admin-worker-busy',
	];
	/** Nothing a connecting machine can change — a human must act. */
	const AUTHORIZATION: readonly DispatchIneligibilityReason[] = [
		'missing-enrollment',
		'missing-consent',
		'missing-phase-capability',
		'phase-not-permitted',
		'missing-cli-capability',
		// Issue #714: a checkout is re-declared only at handshake, so no machine coming
		// online clears this — somebody has to point a worker at the repository.
		'repository-mismatch',
		// Issue #919: reconnecting does not undrain, so a machine coming back must not
		// wake a dispatch a drain refused — only an operator's undrain clears it.
		'worker-draining',
		// Issue #954: no machine coming online can supply a record nobody wrote, so this
		// is classified opposite to its `preserved-worker-unavailable` sibling — which is
		// what gives it the ordinary bounded budget instead of the pin's endless wait.
		'preserved-worker-unknown',
	];

	it('classifies every reason in the union, and no reason twice', () => {
		expect([...AVAILABILITY, ...AUTHORIZATION].sort()).toEqual(
			[...DISPATCH_INELIGIBILITY_REASONS].sort(),
		);
	});

	it('treats a machine that is merely busy, offline, or pinned as an availability wait', () => {
		for (const reason of AVAILABILITY) {
			expect(isAvailabilityRefusal(reason), reason).toBe(true);
		}
	});

	it('treats a refusal only a human can clear as something else entirely', () => {
		for (const reason of AUTHORIZATION) {
			expect(isAvailabilityRefusal(reason), reason).toBe(false);
		}
	});
});

describe('evaluateDispatchEligibility', () => {
	beforeEach(() => {
		listProjectDispatchCandidates.mockClear();
		listProjectDispatchCandidates.mockResolvedValue([]);
		resolveAssignedUser.mockClear();
		resolveAssignedUser.mockResolvedValue(undefined);
	});

	it('reports an unfederated project when nothing is enrolled', async () => {
		// The single-local-worker MVP: no enrollments means no other user's machine
		// is involved, so the local worker keeps running every phase.
		expect(await evaluateDispatchEligibility(gateInput())).toEqual({ status: 'unfederated' });
		expect(resolveAssignedUser).not.toHaveBeenCalled();
	});

	// Issue #750 — `listProjectDispatchCandidates` hands the gate the project's
	// configured worker order, so preferring workers in that order is the candidate
	// walk itself. What matters here is the boundary: the order decides *between*
	// eligible workers and never promotes an ineligible one.
	describe('the project’s configured worker order (issue #750)', () => {
		it('prefers the earliest worker in the project order when several are eligible', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-first'),
				makeCandidate('w-second'),
				makeCandidate('w-third'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-first' } });
		});

		// The same three-worker project with the front-runner ineligible for each of the
		// reasons an operator can actually produce: the next eligible worker takes it,
		// rather than the dispatch waiting for the preferred machine.
		it.each([
			['disconnected', { connected: false }],
			['at its allocated capacity', { activeRuns: 1 }],
			['suspended', { enrollment: { status: 'suspended' as const } }],
			['awaiting approval', { enrollment: { status: 'pending' as const } }],
			['without sharing consent', { enrollment: { sharingConsent: false } }],
			['not allowed the phase here', { enrollment: { allowedPhases: ['review' as const] } }],
			['unable to run any configured CLI', { capabilities: ['codex' as const] }],
		])('skips the first worker when it is %s, taking the next eligible one', async (_why, ineligible) => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-first', ineligible),
				makeCandidate('w-second'),
				makeCandidate('w-third'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-second' } });
		});
	});

	describe('unassigned items', () => {
		it('routes to the first free eligible worker in the project’s worker order', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-busy', { activeRuns: 1 }),
				makeCandidate('w-free'),
				makeCandidate('w-also-free'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-free', assignedUserId: undefined },
			});
		});

		it('takes the unassigned path when no assignee is linked to a SWARM user', async () => {
			// ADR-001 open question 5: an unlinked handle resolves to nothing, which
			// the gate treats as unassigned rather than wedging the project.
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-1', { ownerUserId: BOB })]);
			resolveAssignedUser.mockResolvedValue(undefined);

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-1' } });
		});
	});

	describe('assignee affinity', () => {
		it('routes only to a worker owned by the assignee', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-bob', { ownerUserId: BOB }),
				makeCandidate('w-alice', { ownerUserId: ALICE }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-alice', ownerUserId: ALICE, assignedUserId: ALICE },
			});
		});

		it('picks a free worker among several owned by the assignee', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a1', { activeRuns: 1 }),
				makeCandidate('w-a2'),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-a2' } });
		});

		it('defers as assignee-worker-unavailable when every worker of the assignee is busy', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a1', { activeRuns: 1 }),
				makeCandidate('w-a2', { connected: false }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'assignee-worker-unavailable',
			});
		});

		// Issue #469 — the bug this closes. Affinity is a hard rule with no cross-user
		// fallback, while the ability to run `planning` is deliberately not distributed
		// (a DB-free worker refuses it). Applied to Planning, the two composed into work
		// that could never run at all, so Planning is no longer affinity-gated.
		it('routes planning to another user’s worker despite the assignment', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			// The same fixture is `ineligible` for implementation (the test below it).
			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-bob' },
			});
		});

		// The literal production shape from #469, with both rules composed in one case:
		// the assignee's only machine is a DB-free worker that refuses `planning`, and the
		// DB-capable one belongs to somebody else. Before the fix this item could never be
		// planned; the two assertions below pin each half of the policy against the *same*
		// fixture, so a change to either the phase-capability filter or the affinity
		// predicate cannot silently re-open it.
		it('plans an item whose assignee owns only a worker that cannot plan', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { ownerUserId: ALICE, supportedPhases: LEGACY_DB_FREE_PHASES }),
				makeCandidate('w-host', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-host' } });
		});

		it('still holds the assignee to their own worker for implementation on that fixture', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { ownerUserId: ALICE, supportedPhases: LEGACY_DB_FREE_PHASES }),
				makeCandidate('w-host', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			// Implementation is in `SUPPORTED_DB_FREE_PHASES`, so Alice's own worker takes it
			// — Bob's is never considered. The exemption is Planning's alone.
			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'implementation', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-db-free', assignedUserId: ALICE },
			});
		});

		it('records no assignedUserId on a planning selection', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-alice', { ownerUserId: ALICE }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			// Downstream (`bindSelectedWorker`) reads this to decide between
			// `assignee-worker-unavailable` and `worker-unavailable`. A central phase is
			// not waiting for the assignee's machine, so it must not claim to be.
			if (decision.status !== 'selected') throw new Error('unreachable');
			expect(decision.selection.assignedUserId).toBeUndefined();
		});

		it('does not even resolve the assignee for planning', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-alice')]);

			await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			// Resolving is what *applies* affinity; skipping it is what keeps every
			// downstream consequence consistent rather than resolving and ignoring it.
			expect(resolveAssignedUser).not.toHaveBeenCalled();
		});

		it('plans an item whose assignee owns no enrolled worker at all', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-bob' } });
		});

		it('refuses a busy planning dispatch as worker-unavailable, never assignee-worker-unavailable', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a1', { activeRuns: 1 }),
				makeCandidate('w-a2', { connected: false }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'planning', workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'worker-unavailable' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			// The message frames the wait around the project, not the assignee.
			expect(decision.message).not.toContain('octocat');
		});

		it('never falls back to another user’s free worker', async () => {
			// The core ADR-001 rule: assignment is execution affinity, so a free
			// worker owned by someone else must not take the item.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'assignee-worker-unavailable',
			});
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain('octocat');
		});

		it('picks up a reassignment on the next dispatch', async () => {
			// The gate re-resolves the assignee on every (re)dispatch, so a retry
			// after a reassignment routes to the new assignee's worker.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-alice', { ownerUserId: ALICE }),
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));
			const first = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);
			expect(first).toMatchObject({ status: 'selected', selection: { workerId: 'w-alice' } });

			resolveAssignedUser.mockResolvedValue(assignedTo(BOB, 'hubot'));
			const retry = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
			);

			expect(retry).toMatchObject({ status: 'selected', selection: { workerId: 'w-bob' } });
		});

		it('ignores assignees for a provider that has no assignee concept', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({
					workItem: ASSIGNED_ITEM,
					// A future provider with no assignee concept opts out through this
					// capability flag (`PMProvider.supportsAssignees`), not by type.
					pm: { ...PM, supportsAssignees: false },
				}),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-bob' } });
			expect(resolveAssignedUser).not.toHaveBeenCalled();
		});

		// Issue #1165: a project that requires an assignee opts Planning into affinity.
		describe('with pipeline.requireAssignee (issue #1165)', () => {
			const planning = (overrides: Partial<DispatchGateInput> = {}) =>
				gateInput({
					phase: 'planning',
					workItem: ASSIGNED_ITEM,
					pm: PM,
					requireAssignee: true,
					...overrides,
				});

			it('routes planning only to a worker owned by the assignee', async () => {
				listProjectDispatchCandidates.mockResolvedValue([
					makeCandidate('w-bob', { ownerUserId: BOB }),
					makeCandidate('w-alice', { ownerUserId: ALICE }),
				]);
				resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

				const decision = await evaluateDispatchEligibility(planning());

				expect(decision).toMatchObject({
					status: 'selected',
					selection: { workerId: 'w-alice', assignedUserId: ALICE },
				});
			});

			it('stays unrestricted for planning on the same fixture when the setting is off', async () => {
				listProjectDispatchCandidates.mockResolvedValue([
					makeCandidate('w-bob', { ownerUserId: BOB }),
					makeCandidate('w-alice', { ownerUserId: ALICE }),
				]);
				resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

				const decision = await evaluateDispatchEligibility(planning({ requireAssignee: false }));

				expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-bob' } });
				expect(resolveAssignedUser).not.toHaveBeenCalled();
			});

			it('defers planning when the assignee owns no enrolled worker', async () => {
				listProjectDispatchCandidates.mockResolvedValue([
					makeCandidate('w-bob', { ownerUserId: BOB }),
				]);
				resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

				const decision = await evaluateDispatchEligibility(planning());

				expect(decision).toMatchObject({
					status: 'ineligible',
					reason: 'assignee-worker-unavailable',
				});
			});

			it('defers planning as assignee-worker-unavailable when the assignee’s workers are busy', async () => {
				listProjectDispatchCandidates.mockResolvedValue([
					makeCandidate('w-a1', { activeRuns: 1 }),
					makeCandidate('w-a2', { connected: false }),
					makeCandidate('w-bob', { ownerUserId: BOB }),
				]);
				resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

				const decision = await evaluateDispatchEligibility(planning());

				expect(decision).toMatchObject({
					status: 'ineligible',
					reason: 'assignee-worker-unavailable',
				});
				if (decision.status !== 'ineligible') throw new Error('unreachable');
				expect(decision.message).toContain('octocat');
			});
		});
	});

	describe('structured refusal reasons', () => {
		it('reports revoked sharing consent, naming the fix', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { enrollment: { sharingConsent: false } }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'missing-consent' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain('sharing consent');
		});

		it('reports an enrollment still awaiting approval', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { enrollment: { status: 'pending' } }),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'missing-enrollment',
			});
		});

		it('reports a missing CLI capability and names the configured CLIs', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-1')]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'codex' }] }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'missing-cli-capability' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain('codex');
		});

		it('prefers the transient reason when some worker cleared every structural check', async () => {
			// One worker is merely busy while another is structurally blocked: waiting
			// is the truthful answer, so the busy worker's reason wins.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-unenrolled', { enrollment: { status: 'suspended' } }),
				makeCandidate('w-busy', { activeRuns: 1 }),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'worker-unavailable',
			});
		});
	});

	// Issue #1018. Selection is deterministic — the roster is walked in the project's
	// configured order and the first eligible machine wins — so a worker at the front
	// whose clone cannot serve the reviewed commit won every retry, and the operator's
	// only escape was suspending its enrollment by hand. These pin the preference and,
	// just as importantly, its bound.
	describe('passed-over preference', () => {
		it('sends the retry to another eligible worker, not back to the one that failed', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-stale'),
				makeCandidate('w-has-commit'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ phase: 'review', passedOverWorkerIds: ['w-stale'] }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-has-commit' },
			});
		});

		it('re-admits the listed machine when it is the only eligible one', async () => {
			// The bound. A commit no worker can fetch must spend the ordinary retry
			// budget rather than walk the roster forever, and a single-worker project
			// must never be wedged by a list covering its one machine.
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-stale')]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ phase: 'review', passedOverWorkerIds: ['w-stale'] }),
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-stale' } });
		});

		it('prefers between *eligible* workers only — a listed machine still wins over an ineligible one', async () => {
			// "While another eligible worker exists" is the rule, so a second machine that
			// is merely offline must not turn the preference into a wait for it.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-stale'),
				makeCandidate('w-offline', { connected: false }),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ phase: 'review', passedOverWorkerIds: ['w-stale'] }),
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-stale' } });
		});

		// Issue #1075: a machine whose transport was lost under the run is passed over
		// on exactly the same terms — the caller unions both lists into one input.
		it('passes over a machine whose transport was lost, alongside a commit-unavailable one', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-lost'),
				makeCandidate('w-stale'),
				makeCandidate('w-stable'),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ phase: 'planning', passedOverWorkerIds: ['w-stale', 'w-lost'] }),
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-stable' } });
		});

		it('re-admits the lost machine when it is the only eligible one', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-lost'),
				makeCandidate('w-offline', { connected: false }),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ phase: 'planning', passedOverWorkerIds: ['w-lost'] }),
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-lost' } });
		});

		it('changes nothing for a dispatch with no such record', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-1'), makeCandidate('w-2')]);

			expect(
				await evaluateDispatchEligibility(gateInput({ passedOverWorkerIds: [] })),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-1' } });
		});
	});

	// Issue #567. A continuation's state — a Tier 2 checkpoint, a resumable session,
	// a delivery sidecar — is machine-local, so routing it anywhere but the machine
	// that holds it silently redoes the work. These pin the narrowing itself; the
	// wait it produces is unbounded by `deferWorkerIneligible`.
	describe('preserved-checkout pin', () => {
		it('routes a continuation only to the machine holding its checkout', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-free'),
				makeCandidate('w-preserved'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ preservedWorker: { id: 'w-preserved', name: 'm3_pro_tp' } }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-preserved', pinnedToPreservedWorker: true },
			});
		});

		it('waits for the pinned machine rather than taking a free one, naming it', async () => {
			// The observed failure: the pinned machine is busy and another worker is
			// idle and eligible. Every other worker is irrelevant — the state is not
			// on them — so this must refuse rather than select.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-free'),
				makeCandidate('w-preserved', { activeRuns: 1 }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ preservedWorker: { id: 'w-preserved', name: 'm3_pro_tp' } }),
			);

			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'preserved-worker-unavailable',
			});
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain('m3_pro_tp');
			expect(decision.message).toContain('Reset & restart');
		});

		// Issue #1141: a pinned machine that lost its transport under this run is waited
		// for on a bound, and the refusal says so — not "this wait does not time out".
		it('says a lost pinned machine lost its connection and when SWARM stops waiting', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-free')]);
			const waitEndsAt = new Date('2026-10-28T09:00:00.000Z');

			const decision = await evaluateDispatchEligibility(
				gateInput({
					preservedWorker: {
						id: 'w-preserved',
						name: 'm3_pro_tp',
						lostTransportWaitEndsAt: waitEndsAt,
					},
				}),
			);

			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'preserved-worker-unavailable',
			});
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain("worker 'm3_pro_tp'");
			expect(decision.message).toContain('lost its connection');
			expect(decision.message).toContain('until 2026-10-28T09:00:00.000Z');
			expect(decision.message).toContain('Reset & restart');
			expect(decision.message).not.toContain('does not time out');
			// The same refusal covers a machine that has reconnected but is busy, so the
			// text must not claim it is still disconnected.
			expect(decision.message).toContain('is not available to take it yet');
			expect(decision.message).not.toContain('has not come back');
		});

		it('waits for a pinned machine that is no longer an enrolled candidate at all', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-free')]);

			expect(
				await evaluateDispatchEligibility(gateInput({ preservedWorker: { id: 'w-gone' } })),
			).toMatchObject({ status: 'ineligible', reason: 'preserved-worker-unavailable' });
		});

		it('names the machine by id when its display name could not be resolved', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-free')]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ preservedWorker: { id: 'w-gone' } }),
			);

			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain('w-gone');
		});

		it('keeps a structural refusal from the pinned machine actionable and its own', async () => {
			// Only "busy or offline" becomes the unbounded wait. Revoked consent names
			// something an operator must fix and will not resolve on its own, so it
			// keeps its own reason — and therefore its own bounded budget.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-preserved', { enrollment: { sharingConsent: false } }),
			]);

			expect(
				await evaluateDispatchEligibility(gateInput({ preservedWorker: { id: 'w-preserved' } })),
			).toMatchObject({ status: 'ineligible', reason: 'missing-consent' });
		});

		it('outranks assignee affinity when the two disagree', async () => {
			// The item was reassigned after the checkout was preserved. Intersecting the
			// two narrowings would wait forever for a machine that cannot hold the
			// state; the preserved machine is the only one that can continue this run.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-preserved', { ownerUserId: BOB }),
				makeCandidate('w-assignee', { ownerUserId: ALICE }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));

			expect(
				await evaluateDispatchEligibility(
					gateInput({
						workItem: ASSIGNED_ITEM,
						pm: PM,
						preservedWorker: { id: 'w-preserved' },
					}),
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-preserved' } });
		});

		it('leaves an unpinned dispatch routing exactly as before', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-1')]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-1', pinnedToPreservedWorker: false },
			});
		});

		// Issue #954. The other half of the pin: a continuation whose machine nobody
		// recorded used to route unpinned, which is the same silent start-over the pin
		// exists to prevent. It is refused instead — but only where there is another
		// machine it could have been mis-routed to.
		describe('a continuation whose machine is unknown (issue #954)', () => {
			it('refuses rather than routing it to a free worker', async () => {
				listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-free')]);

				const decision = await evaluateDispatchEligibility(
					gateInput({ preservedWorkerUnknown: true }),
				);

				expect(decision).toMatchObject({
					status: 'ineligible',
					reason: 'preserved-worker-unknown',
				});
				if (decision.status !== 'ineligible') throw new Error('unreachable');
				// Names the reason, and the one action that ends it.
				expect(decision.message).toContain('SWARM has no record of which machine holds this');
				expect(decision.message).toContain('Reset & restart');
			});

			it('leaves an unfederated project running it exactly as today', async () => {
				// The carve-out that must not regress: with nothing enrolled there is no
				// other machine to mis-route to, so the refusal has nothing to protect.
				listProjectDispatchCandidates.mockResolvedValue([]);

				expect(
					await evaluateDispatchEligibility(gateInput({ preservedWorkerUnknown: true })),
				).toEqual({ status: 'unfederated' });
			});

			it('is a refusal no machine coming online can clear, so its wait is bounded', async () => {
				// Unlike `preserved-worker-unavailable`, which waits forever for a machine
				// that really will come back.
				expect(isAvailabilityRefusal('preserved-worker-unknown')).toBe(false);
			});
		});
	});

	describe('ordered model targets (issues #345/#346)', () => {
		it('prefers a higher-priority target a worker can run over a free worker on a lower one', async () => {
			// The addendum's case: a free claude-only worker must not win the
			// lower-priority claude target while a codex worker can serve the
			// higher-priority codex target.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-claude', { capabilities: ['claude'] }),
				makeCandidate('w-codex', { capabilities: ['codex'] }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'codex' }, { cli: 'claude' }] }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-codex', targetIndex: 0, cli: 'codex', skippedClis: [] },
			});
		});

		it('falls to a lower-priority target when no worker can serve the preferred one', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-claude', { capabilities: ['claude'] }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'codex' }, { cli: 'claude', model: 'sonnet' }] }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: {
					workerId: 'w-claude',
					targetIndex: 1,
					cli: 'claude',
					target: { cli: 'claude', model: 'sonnet' },
					skippedClis: ['codex'],
				},
			});
		});

		it('honours the enrollment’s allowed CLIs, not only the worker’s capabilities', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', {
					capabilities: ['claude', 'codex'],
					enrollment: { allowedClis: ['claude'] },
				}),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'codex' }, { cli: 'claude' }] }),
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { targetIndex: 1, cli: 'claude' },
			});
		});

		it('refuses rather than falling back to targets[0] when no worker can run any target', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { capabilities: ['claude'] }),
			]);

			expect(
				await evaluateDispatchEligibility(gateInput({ targets: [{ cli: 'codex' }] })),
			).toMatchObject({ status: 'ineligible', reason: 'missing-cli-capability' });
		});

		it('resolves a target with no cli against the phase’s coded default', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { capabilities: ['codex'] }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{}], phaseDefaultCli: 'codex' }),
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { cli: 'codex' } });
		});
	});

	// Issue #1416 — "Shuffle workers". With it on, the roster is walked least recently
	// dispatched first instead of in the configured order, so a chain of blocking tasks
	// spreads over the project's machines. It is a preference between eligible workers
	// only: every eligibility rule still applies, and a free eligible worker is always
	// taken rather than waited past.
	describe('the “Shuffle workers” rotation (issue #1416)', () => {
		const T0 = Date.parse('2026-11-01T00:00:00Z');

		/** A candidate whose enrollment last took a phase run `minutes` after T0 (`null` = never). */
		function lastTook(
			id: string,
			minutes: number | null,
			overrides: Parameters<typeof makeCandidate>[1] = {},
		): WorkerDispatchCandidate {
			return makeCandidate(id, {
				...overrides,
				enrollment: {
					lastDispatchedAt: minutes === null ? null : new Date(T0 + minutes * 60_000),
					...overrides.enrollment,
				},
			});
		}

		/**
		 * Dispatch `count` tasks one after another, each stamping its chosen worker the
		 * way `claimWorkerForDispatch` does, and report who took each — the
		 * one-runnable-task-at-a-time chain the issue describes.
		 */
		async function dispatchChain(
			fleet: WorkerDispatchCandidate[],
			count: number,
			input: Partial<DispatchGateInput> = {},
		): Promise<string[]> {
			const taken: string[] = [];
			for (let turn = 1; turn <= count; turn++) {
				listProjectDispatchCandidates.mockResolvedValue(fleet);
				const decision = await evaluateDispatchEligibility(
					gateInput({ shuffleWorkers: true, ...input }),
				);
				if (decision.status !== 'selected') throw new Error(`turn ${turn}: ${decision.status}`);
				const { workerId } = decision.selection;
				taken.push(workerId);
				fleet = fleet.map((candidate) =>
					candidate.worker.id === workerId
						? {
								...candidate,
								enrollment: {
									...candidate.enrollment,
									lastDispatchedAt: new Date(T0 + (100 + turn) * 60_000),
								},
							}
						: candidate,
				);
			}
			return taken;
		}

		it('keeps the configured order exactly when shuffle is off, however recently the first worker ran', async () => {
			const fleet = [lastTook('w-a', 30), lastTook('w-b', null), lastTook('w-c', 10)];
			for (const shuffleWorkers of [undefined, false]) {
				listProjectDispatchCandidates.mockResolvedValue(fleet);
				expect(await evaluateDispatchEligibility(gateInput({ shuffleWorkers }))).toMatchObject({
					status: 'selected',
					selection: { workerId: 'w-a' },
				});
				// …and the pool path keeps it too.
				expect(
					await evaluateDispatchEligibility(
						gateInput({ shuffleWorkers, dispatchId: 'd-self', phase: 'review' }),
						{
							loadPoolDemands: async () => [
								{
									dispatchId: 'd-self',
									phase: 'review',
									targets: [{}],
									phaseDefaultCli: 'claude',
									repository: REPOSITORY,
								},
							],
						},
					),
				).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
			}
		});

		it('hands consecutive tasks to successive workers in list order, wrapping after the last', async () => {
			const fleet = [lastTook('w-a', null), lastTook('w-b', null), lastTook('w-c', null)];

			expect(await dispatchChain(fleet, 7)).toEqual([
				'w-a',
				'w-b',
				'w-c',
				'w-a',
				'w-b',
				'w-c',
				'w-a',
			]);
		});

		it('offers the next task to the worker after the one that took the last task', async () => {
			// `w-b` took the most recent task; `w-c` and then `w-a` are next in line.
			const fleet = [lastTook('w-a', 1), lastTook('w-b', 2), lastTook('w-c', 0)];

			expect(await dispatchChain(fleet, 3)).toEqual(['w-c', 'w-a', 'w-b']);
		});

		it('skips a busy next-in-line worker for the one after it, and offers it the task after that', async () => {
			const fleet = [lastTook('w-a', 3), lastTook('w-b', 1, { activeRuns: 1 }), lastTook('w-c', 2)];
			listProjectDispatchCandidates.mockResolvedValue(fleet);

			expect(await evaluateDispatchEligibility(gateInput({ shuffleWorkers: true }))).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-c' },
			});

			// `w-b` frees up: having been skipped, it is first in line rather than a lap away.
			const freed = [lastTook('w-a', 3), lastTook('w-b', 1), lastTook('w-c', 4)];
			listProjectDispatchCandidates.mockResolvedValue(freed);
			expect(await evaluateDispatchEligibility(gateInput({ shuffleWorkers: true }))).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-b' },
			});
		});

		it('never selects an ineligible worker, however long ago it last ran', async () => {
			// Each of these is the least recently used and would be next in line, but
			// cannot take the task; the most recently used eligible worker gets it.
			const ineligible: Array<[string, Parameters<typeof makeCandidate>[1]]> = [
				['offline', { connected: false }],
				['draining', { drainingSince: new Date(T0) }],
				['no consent', { enrollment: { sharingConsent: false } }],
				['suspended', { enrollment: { status: 'suspended' } }],
				['phase not declared', { supportedPhases: ['review'] }],
				['phase not allowed', { enrollment: { allowedPhases: ['review'] } }],
				['cli missing', { capabilities: ['codex'] }],
				['cli cooling', { rateLimitedClis: new Map([['claude', new Date(T0 + 3_600_000)]]) }],
				['other repository', { repositories: [OTHER_REPOSITORY] }],
			];
			for (const [label, overrides] of ineligible) {
				listProjectDispatchCandidates.mockResolvedValue([
					lastTook('w-recent', 50),
					lastTook('w-stale', null, overrides),
				]);
				expect(
					await evaluateDispatchEligibility(gateInput({ shuffleWorkers: true })),
					label,
				).toMatchObject({ status: 'selected', selection: { workerId: 'w-recent' } });
			}
		});

		it('still dispatches to the only free eligible worker even when it took the last task', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				lastTook('w-busy', null, { activeRuns: 1 }),
				lastTook('w-only', 99),
			]);

			expect(await evaluateDispatchEligibility(gateInput({ shuffleWorkers: true }))).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-only' },
			});
		});

		it('refuses exactly as it would without shuffle when nobody is eligible', async () => {
			const fleet = [
				lastTook('w-a', null, { activeRuns: 1 }),
				lastTook('w-b', 5, { connected: false }),
			];
			listProjectDispatchCandidates.mockResolvedValue(fleet);
			const shuffled = await evaluateDispatchEligibility(gateInput({ shuffleWorkers: true }));
			listProjectDispatchCandidates.mockResolvedValue(fleet);
			const fixed = await evaluateDispatchEligibility(gateInput());

			expect(shuffled).toEqual(fixed);
			expect(shuffled).toMatchObject({ status: 'ineligible', reason: 'worker-unavailable' });
		});

		it('rotates only among the assignee’s own workers on an affinity-gated phase', async () => {
			resolveAssignedUser.mockResolvedValue(assignedTo(BOB));
			const fleet = [
				lastTook('w-alice', null),
				lastTook('w-bob-1', null, { ownerUserId: BOB }),
				lastTook('w-bob-2', null, { ownerUserId: BOB }),
			];

			expect(
				await dispatchChain(fleet, 3, { workItem: ASSIGNED_ITEM, pm: PM, phase: 'implementation' }),
			).toEqual(['w-bob-1', 'w-bob-2', 'w-bob-1']);
		});

		it('keeps a continuation on the machine holding its preserved checkout', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				lastTook('w-a', null),
				lastTook('w-preserved', 99),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ shuffleWorkers: true, preservedWorker: { id: 'w-preserved' } }),
				),
			).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-preserved', pinnedToPreservedWorker: true },
			});
		});

		it('offers the rotation’s pick to the pool when nothing contends for it', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				lastTook('w-a', 2),
				lastTook('w-b', 1),
				lastTook('w-c', 3),
			]);
			const loadPoolDemands = vi.fn(async () => [
				{
					dispatchId: 'd-self',
					phase: 'review' as const,
					targets: [{}],
					phaseDefaultCli: 'claude' as const,
					repository: REPOSITORY,
				},
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ shuffleWorkers: true, dispatchId: 'd-self', phase: 'review' }),
					{ loadPoolDemands },
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-b' } });
			expect(loadPoolDemands).toHaveBeenCalled();
		});
	});

	// Issue #919. A drained machine is one an operator took out of the pool so it can be
	// restarted; the gate must route around it rather than fail the work, and must not
	// report the wait as one that clears by itself.
	describe('a drained machine (issue #919)', () => {
		it('selects another eligible machine instead of the drained one', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-draining', { drainingSince: new Date('2026-09-13T10:00:00Z') }),
				makeCandidate('w-free'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-free' } });
		});

		it('refuses with worker-draining, as an authorization wait, when every machine is drained', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-draining', { drainingSince: new Date('2026-09-13T10:00:00Z') }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'worker-draining' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			// A machine reconnecting cannot undrain itself, so the deferral must record
			// `worker-authorization` rather than the self-clearing `worker-eligibility`.
			expect(isAvailabilityRefusal(decision.reason)).toBe(false);
			// …and the message names the one action that ends the wait.
			expect(decision.message).toContain('swarm workers undrain');
		});

		it('still reports worker-unavailable while another machine is merely busy', async () => {
			// The best news available wins: the busy machine really will free up, whereas
			// the drained one waits on a human.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-draining', { drainingSince: new Date('2026-09-13T10:00:00Z') }),
				makeCandidate('w-busy', { activeRuns: 1 }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'worker-unavailable' });
		});
	});

	// Issue #981. A machine whose CLI reported a usage limit on a real run is given no
	// more work on *that* CLI until the recorded instant — and keeps taking work on its
	// others. These pin the gate's half of that; the record itself is written from the
	// control-plane settle and expires by construction.
	describe('a CLI cool-down (issue #981)', () => {
		const RESET_AT = new Date('2026-09-15T14:20:00Z');
		const LATER = new Date('2026-09-15T18:00:00Z');

		/** Criterion 1: the pair is not selected again until the expiry passes. */
		it('refuses the only machine while it is cooling on the target’s CLI', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { rateLimitedClis: new Map([['claude', RESET_AT]]) }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'claude' }] }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'cli-rate-limited' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			// The CLI and the instant work resumes — the difference between "something is
			// wrong" and "this runs again at 14:20".
			expect(decision.message).toContain('claude');
			expect(decision.message).toContain(RESET_AT.toISOString());
			// Time alone clears it, so the deferral records the self-clearing wait.
			expect(isAvailabilityRefusal(decision.reason)).toBe(true);
		});

		/** Criterion 2, at gate level: worker order is a preference, not a filter. */
		it('selects a healthy machine below the cooling one in the worker order', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-cooling', {
					capabilities: ['claude', 'codex'],
					rateLimitedClis: new Map([['claude', RESET_AT]]),
				}),
				makeCandidate('w-healthy'),
			]);

			expect(
				await evaluateDispatchEligibility(gateInput({ targets: [{ cli: 'claude' }] })),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-healthy' } });
		});

		/** Criterion 3: fall through to the next target whose CLI somebody can still serve. */
		it('falls to the next configured target when every machine is cooling on the preferred CLI', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', {
					capabilities: ['claude', 'codex'],
					rateLimitedClis: new Map([['claude', RESET_AT]]),
				}),
				makeCandidate('w-2', {
					capabilities: ['claude', 'codex'],
					rateLimitedClis: new Map([['claude', LATER]]),
				}),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ targets: [{ cli: 'claude' }, { cli: 'codex' }] }),
				),
			).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-1', targetIndex: 1, cli: 'codex', skippedClis: ['claude'] },
			});
		});

		/** Criterion 4: no target serveable at all defers on the token-free path. */
		it('refuses when every machine is cooling on every configured target’s CLI', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', {
					capabilities: ['claude', 'codex'],
					rateLimitedClis: new Map([
						['claude', LATER],
						['codex', RESET_AT],
					]),
				}),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'claude' }, { cli: 'codex' }] }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'cli-rate-limited' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			// The *soonest* expiry, because the first record to lapse is the first
			// re-check that can select somebody.
			expect(decision.message).toContain(RESET_AT.toISOString());
			expect(decision.message).not.toContain(LATER.toISOString());
		});

		// A cool-down is the nearest miss of every structural reason — the predicate
		// judges it last — so it outranks one in the aggregate.
		it('aggregates above a structural refusal from another machine', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-unenrolled', { enrollment: { status: 'suspended' } }),
				makeCandidate('w-cooling', { rateLimitedClis: new Map([['claude', RESET_AT]]) }),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'cli-rate-limited',
			});
		});

		// …but not above `worker-unavailable`: a busy machine frees up without any
		// allowance having to refill, which stays the best news available.
		it('still reports worker-unavailable while another machine is merely busy', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-cooling', { rateLimitedClis: new Map([['claude', RESET_AT]]) }),
				makeCandidate('w-busy', { activeRuns: 1 }),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'worker-unavailable',
			});
		});

		// The same constraint in pool-demand reconstruction (issue #533): a cooling
		// machine is not an option a contender has, so it must not be counted as one.
		it('does not count a cooling machine among a contender’s eligible workers', async () => {
			// This Planning dispatch runs on claude and either machine can serve it. The
			// Review contender runs on codex, and `w-b` is cooling on codex — so `w-a` is
			// the only machine Review can use, and Planning must step aside onto `w-b`.
			// Counted as one of Review's options, `w-b` makes Review look like it has an
			// alternative it does not have, and Planning keeps `w-a` instead.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a', { capabilities: ['claude', 'codex'] }),
				makeCandidate('w-b', {
					capabilities: ['claude', 'codex'],
					rateLimitedClis: new Map([['codex', RESET_AT]]),
				}),
			]);
			const loadPoolDemands = vi.fn(async () => [
				{
					dispatchId: 'd-planning',
					phase: 'planning' as const,
					targets: [{ cli: 'claude' as const }],
					phaseDefaultCli: 'claude' as const,
					repository: REPOSITORY,
				},
				{
					dispatchId: 'd-review',
					phase: 'review' as const,
					targets: [{ cli: 'codex' as const }],
					phaseDefaultCli: 'codex' as const,
					repository: REPOSITORY,
				},
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({
						dispatchId: 'd-planning',
						phase: 'planning',
						targets: [{ cli: 'claude' }],
					}),
					{ loadPoolDemands },
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-b' } });
		});
	});

	// Issue #1500: a real run reported the machine's CLI is logged out. The pair — not
	// the machine — is taken out of rotation, and the wait names both.
	describe('a logged-out CLI (issue #1500)', () => {
		it('selects a healthy machine below the logged-out one in the worker order', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-out', { loggedOutClis: new Set(['claude']) }),
				makeCandidate('w-healthy'),
			]);

			expect(
				await evaluateDispatchEligibility(gateInput({ targets: [{ cli: 'claude' }] })),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-healthy' } });
		});

		it('keeps the same machine routable on its other CLIs', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', {
					capabilities: ['claude', 'codex'],
					loggedOutClis: new Set(['claude']),
				}),
			]);

			expect(
				await evaluateDispatchEligibility(
					gateInput({ targets: [{ cli: 'claude' }, { cli: 'codex' }] }),
				),
			).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-1', cli: 'codex', skippedClis: ['claude'] },
			});
		});

		it('refuses with a message naming the worker and the CLI when every candidate is logged out', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('mbp-2', { loggedOutClis: new Set(['claude']) }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ targets: [{ cli: 'claude' }] }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'cli-logged-out' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain("worker 'worker-mbp-2' (claude)");
			expect(decision.message).toContain('claude auth login');
			expect(decision.message).toContain('resumes by itself');
			expect(decision.message).toContain('Other CLIs on the same machine are unaffected');
			expect(isAvailabilityRefusal(decision.reason)).toBe(true);
		});

		it('names each logged-out pair once, across targets and machines', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('a', { loggedOutClis: new Set(['claude']) }),
				makeCandidate('b', {
					capabilities: ['claude', 'codex'],
					loggedOutClis: new Set(['claude', 'codex']),
				}),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({
					targets: [{ cli: 'claude' }, { cli: 'codex' }, { cli: 'claude', model: 'x' }],
				}),
			);

			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.reason).toBe('cli-logged-out');
			expect(decision.message).toContain(
				"worker 'worker-a' (claude), worker 'worker-b' (claude), worker 'worker-b' (codex)",
			);
		});

		// A cool-down ends by itself at a known instant — better news than a login.
		it('aggregates to cli-rate-limited when another machine is merely cooling', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-out', { loggedOutClis: new Set(['claude']) }),
				makeCandidate('w-cooling', {
					rateLimitedClis: new Map([['claude', new Date('2026-09-15T14:20:00Z')]]),
				}),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'cli-rate-limited',
			});
		});

		it('aggregates above a structural refusal from another machine', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-unenrolled', { enrollment: { status: 'suspended' } }),
				makeCandidate('w-out', { loggedOutClis: new Set(['claude']) }),
			]);

			expect(await evaluateDispatchEligibility(gateInput())).toMatchObject({
				status: 'ineligible',
				reason: 'cli-logged-out',
			});
		});

		// Only `worker-unavailable` is re-framed for a pin: the login is what ends this
		// wait, so the refusal keeps naming it.
		it('keeps cli-logged-out for a run pinned to a logged-out machine', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-free'),
				makeCandidate('w-preserved', { loggedOutClis: new Set(['claude']) }),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ preservedWorker: { id: 'w-preserved', name: 'm3_pro_tp' } }),
			);

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'cli-logged-out' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			expect(decision.message).toContain("worker 'worker-w-preserved' (claude)");
		});
	});

	// Issue #714. A machine holding no checkout of a task's repository can run no phase
	// of it (a machine may hold several, issue #1056). The gate skips such a machine up front rather than selecting it,
	// claiming it, and having the worker refuse the assignment terminally (issue #688).
	describe('the task’s repository (issue #714)', () => {
		it('selects the machine whose checkout is the task’s repository', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-other', { repositories: [OTHER_REPOSITORY] }),
				makeCandidate('w-mine', { repositories: [REPOSITORY] }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-mine' } });
		});

		it('refuses with repository-mismatch when no machine holds it', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-other', { repositories: [OTHER_REPOSITORY] }),
				makeCandidate('w-third', { repositories: ['smarttechbrewery/cascade'] }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'repository-mismatch' });
			if (decision.status !== 'ineligible') throw new Error('unreachable');
			// The wait needs a human — a machine connecting cannot re-point a checkout — so
			// the deferral records `worker-authorization` rather than `worker-eligibility`.
			expect(isAvailabilityRefusal(decision.reason)).toBe(false);
			// And the message names the repository plus the action that ends the wait —
			// which since issue #1058 is giving a machine *another* checkout, not re-pointing
			// its only one, so the remedy says the setting takes several.
			expect(decision.message).toContain(REPOSITORY);
			expect(decision.message).toContain('SWARM_WORKER_REPO_ROOT');
			expect(decision.message).toMatch(/takes several/);
		});

		it('still reports worker-unavailable while a matching machine is merely busy', async () => {
			// The best news available wins: one machine does hold this repository and is only
			// occupied, so the wait clears by itself and must not read as an authorization one.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-other', { repositories: [OTHER_REPOSITORY] }),
				makeCandidate('w-mine-busy', { repositories: [REPOSITORY], activeRuns: 1 }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'worker-unavailable' });
		});

		it('selects a machine holding several checkouts for a run of its second repository', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-other', { repositories: [OTHER_REPOSITORY] }),
				makeCandidate('w-both', { repositories: ['smarttechbrewery/cascade', REPOSITORY] }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-both' } });
		});

		it('still skips a machine holding several checkouts, none of them the task’s', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-neither', {
					repositories: [OTHER_REPOSITORY, 'smarttechbrewery/cascade'],
				}),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'repository-mismatch' });
		});

		it('keeps a machine that declared no repository selectable', async () => {
			// An unidentifiable checkout must not become unroutable (issues #688, #690): the
			// provision-time `origin` check is still its guard.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-other', { repositories: [OTHER_REPOSITORY] }),
				makeCandidate('w-undeclared', { repositories: [] }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput());

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-undeclared' },
			});
		});
	});

	// Issue #533. The gate judges one dispatch, but the project runs several at once,
	// so "the first eligible worker" can spend a capability another runnable phase
	// uniquely needs. These pin the pool policy *and* its limits: it reorders the
	// preference between eligible workers, and nothing more.
	describe('pool-aware worker selection (issue #533)', () => {
		/** Every phase but the scarce one, for the machine that cannot plan. */
		const WITHOUT_PLANNING = ALL_TRIGGER_PHASES.filter((phase) => phase !== 'planning');

		/** The incident's fleet: only `w-a` can plan; either machine can review. */
		function planningScarceFleet(): WorkerDispatchCandidate[] {
			return [makeCandidate('w-a'), makeCandidate('w-b', { supportedPhases: WITHOUT_PLANNING })];
		}

		/** One other runnable dispatch, in the shape the caller reads off the dispatch rows. */
		function demand(
			dispatchId: string,
			phase: DispatchGateInput['phase'],
			repository: string | undefined = REPOSITORY,
		): RunnableDispatchDemand {
			return { dispatchId, phase, targets: [{}], phaseDefaultCli: 'claude', repository };
		}

		it('leaves the only planning-capable worker free for a runnable planning dispatch', async () => {
			listProjectDispatchCandidates.mockResolvedValue(planningScarceFleet());
			// Review is ranked first — the arrival order that produced the incident, in
			// which taking `w-a` left Planning with nowhere to run.
			const loadPoolDemands = vi.fn(async () => [
				demand('d-review', 'review'),
				demand('d-planning', 'planning'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-review', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-b' } });
		});

		it('reaches the same assignment when the planning dispatch is ranked first', async () => {
			listProjectDispatchCandidates.mockResolvedValue(planningScarceFleet());
			const loadPoolDemands = vi.fn(async () => [
				demand('d-planning', 'planning'),
				demand('d-review', 'review'),
			]);

			// Planning takes the worker only it can use…
			expect(
				await evaluateDispatchEligibility(
					gateInput({ dispatchId: 'd-planning', phase: 'planning' }),
					{
						loadPoolDemands,
					},
				),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
			// …and Review, gating against the same snapshot, still routes around it.
			expect(
				await evaluateDispatchEligibility(gateInput({ dispatchId: 'd-review', phase: 'review' }), {
					loadPoolDemands,
				}),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-b' } });
		});

		it('keeps the first eligible worker when nothing else is contending for it', async () => {
			listProjectDispatchCandidates.mockResolvedValue(planningScarceFleet());
			const loadPoolDemands = vi.fn(async () => [demand('d-review', 'review')]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-review', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
		});

		it('runs anyway on its first eligible worker when the pool has no slot for it', async () => {
			// Two higher-ranked demands claim both machines. Yielding would idle a worker
			// this dispatch can use for a dispatch whose wake-up may not have fired, so
			// the pool's answer is a preference, not a refusal.
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-a'), makeCandidate('w-b')]);
			const loadPoolDemands = vi.fn(async () => [
				demand('d-first', 'review'),
				demand('d-second', 'review'),
				demand('d-self', 'review'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-self', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
		});

		it('never trades target priority for pool utilisation', async () => {
			// The preferred codex target runs only on `w-a`, which the planning dispatch
			// also needs. Target priority is a hard rule, so Review still takes `w-a` and
			// Planning waits — the pool chooses between workers, never between targets.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a', { capabilities: ['claude', 'codex'] }),
				makeCandidate('w-b', { capabilities: ['claude'], supportedPhases: WITHOUT_PLANNING }),
			]);
			const loadPoolDemands = vi.fn(async () => [
				demand('d-review', 'review'),
				demand('d-planning', 'planning'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({
					dispatchId: 'd-review',
					phase: 'review',
					targets: [{ cli: 'codex' }, { cli: 'claude' }],
				}),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-a', targetIndex: 0, cli: 'codex' },
			});
		});

		it('spends nothing on the pool read when only one worker is eligible', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a'),
				makeCandidate('w-busy', { activeRuns: 1 }),
			]);
			const loadPoolDemands = vi.fn(async () => [demand('d-self', 'review')]);

			await evaluateDispatchEligibility(gateInput({ dispatchId: 'd-self', phase: 'review' }), {
				loadPoolDemands,
			});

			expect(loadPoolDemands).not.toHaveBeenCalled();
		});

		it('keeps today’s pick when the pool read is unavailable or the dispatch is unnamed', async () => {
			listProjectDispatchCandidates.mockResolvedValue(planningScarceFleet());
			// A failed read reports `undefined` — scheduling preference must never be the
			// reason a ready dispatch waits.
			const loadPoolDemands = vi.fn(async () => undefined);

			expect(
				await evaluateDispatchEligibility(gateInput({ dispatchId: 'd-review', phase: 'review' }), {
					loadPoolDemands,
				}),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
			// And a caller with no dispatch row cannot recognise its own share, so it does
			// not read the pool at all.
			expect(
				await evaluateDispatchEligibility(gateInput({ phase: 'review' }), { loadPoolDemands }),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
			expect(loadPoolDemands).toHaveBeenCalledTimes(1);
		});

		it('fills a worker’s spare allocation before diverting to another machine', async () => {
			// `w-a` is allocated two slots and running one, so it can still serve both the
			// review and the planning dispatch — there is no scarcity to preserve.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a', { enrollment: { concurrencyAllocation: 2 }, activeRuns: 0 }),
				makeCandidate('w-b', { supportedPhases: WITHOUT_PLANNING }),
			]);
			const loadPoolDemands = vi.fn(async () => [
				demand('d-review', 'review'),
				demand('d-planning', 'planning'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-review', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
		});

		// Issue #714. A contender is narrowed by its *own* repository, read off its stored
		// payload, so contention is only ever counted between dispatches that can actually
		// share a machine.
		it('does not let a contender for another repository reserve this repository’s machine', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a'),
				makeCandidate('w-b', { supportedPhases: WITHOUT_PLANNING }),
			]);
			// The planning contender belongs to a repository neither machine holds, so it can
			// run nowhere — there is no scarcity to preserve and Review keeps its first pick.
			const loadPoolDemands = vi.fn(async () => [
				demand('d-review', 'review'),
				demand('d-planning', 'planning', OTHER_REPOSITORY),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-review', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-a' } });
		});

		it('judges a contender that names no repository against every machine', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-a'),
				makeCandidate('w-b', { supportedPhases: WITHOUT_PLANNING }),
			]);
			// A payload written before repositories were routable names none, which means the
			// project's *default* entry — not necessarily the one this gate scoped. So the
			// check is skipped rather than guessed at, leaving the contender's eligible set a
			// superset: Review routes around the only planning-capable machine, and still runs.
			const loadPoolDemands = vi.fn(async () => [
				demand('d-review', 'review'),
				demand('d-planning', 'planning', undefined),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-review', phase: 'review' }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-b' } });
		});

		it('holds an affinity-gated dispatch to its assignee’s worker under contention', async () => {
			// The pool may only reorder *eligible* workers: Alice's item cannot be routed
			// to Bob's machine to make room, so it takes hers and the contender waits.
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-alice', { ownerUserId: ALICE }),
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));
			const loadPoolDemands = vi.fn(async () => [
				demand('d-other', 'review'),
				demand('d-self', 'implementation'),
			]);

			const decision = await evaluateDispatchEligibility(
				gateInput({ dispatchId: 'd-self', workItem: ASSIGNED_ITEM, pm: PM }),
				{ loadPoolDemands },
			);

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-alice', assignedUserId: ALICE },
			});
		});
	});

	// The control plane (issue #407) folds a transport-connectivity predicate into
	// the gate so only socket-connected workers are selectable — a worker whose DB
	// lease reads live but whose `/worker/stream` socket is not open on this router
	// is not chosen. The predicate only ever narrows: passing none preserves the
	// in-process behavior above.
	describe('transport connectivity (issue #407)', () => {
		it('skips a DB-live-but-not-connected worker and picks the first connected one', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-offline-socket'),
				makeCandidate('w-connected'),
			]);
			// Both are DB-live and eligible; only the second holds a live socket here.
			const isWorkerConnected = (id: string) => id === 'w-connected';

			const decision = await evaluateDispatchEligibility(gateInput(), { isWorkerConnected });

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-connected' },
			});
		});

		it('defers (ineligible) when the only eligible worker is not socket-connected', async () => {
			listProjectDispatchCandidates.mockResolvedValue([makeCandidate('w-1')]);

			const decision = await evaluateDispatchEligibility(gateInput(), {
				isWorkerConnected: () => false,
			});

			// A live-lease-only worker resolves as `worker-unavailable`, so the durable
			// dispatch stays pending until a worker connects — never a blind dispatch.
			expect(decision).toMatchObject({ status: 'ineligible', reason: 'worker-unavailable' });
		});

		// Issue #467 — the bug this closes. A daemon that refuses `planning` used to be
		// discovered only from the worker's terminal failure frame, which the dispatcher
		// cannot re-route. The gate refuses such a candidate up front. Driven by a
		// pre-#536 daemon's declaration, since today's DB-free daemon declares planning.
		it('never selects a worker that cannot plan, deferring instead of dispatching', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { supportedPhases: LEGACY_DB_FREE_PHASES }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'planning' }));

			// Ineligible, not selected: the shared path defers this as a wait for an
			// eligible worker instead of settling the run as failed.
			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'missing-phase-capability',
			});
		});

		// Issue #536's dispatch-side outcome: a DB-free daemon now declares `planning`,
		// so it is selected for it rather than refused — the machine no longer decides
		// which phases an instance can run.
		it('selects a DB-free worker for planning once its daemon declares it', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { supportedPhases: DB_FREE_PHASES }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'planning' }));

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-db-free' } });
		});

		// The refusal text is posted on the board item once the recheck budget is spent,
		// so it must describe the phase that actually failed rather than always narrating
		// the planning/DB-free case.
		it('names the refused phase without asserting it is planning', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-narrow', { supportedPhases: ['implementation'] }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'review' }));

			expect(decision.status).toBe('ineligible');
			if (decision.status !== 'ineligible') return;
			expect(decision.message).toContain("'review'");
			expect(decision.message).not.toContain('planning');
		});

		it('still selects that DB-free worker for a phase it does declare', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { supportedPhases: DB_FREE_PHASES }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'implementation' }));

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-db-free' },
			});
		});

		// The mixed fleet: selection order (first-free) would have offered the DB-free
		// worker first, so this is what previously made a Planning dispatch die at
		// random even though a capable worker was connected and eligible.
		it('routes planning past a worker that cannot plan to the one behind it', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-db-free', { supportedPhases: LEGACY_DB_FREE_PHASES }),
				makeCandidate('w-host'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'planning' }));

			expect(decision).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-host' },
			});
		});

		// Issue #509: the owner's per-enrollment selection is the second phase gate, and
		// the fleet-level behaviour has to match the machine-declaration one — defer,
		// name the phase, and route past the narrowed worker to one that permits it.
		it('never selects a worker whose enrollment does not permit the phase', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-1', { enrollment: { allowedPhases: ['implementation'] } }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'review' }));

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'phase-not-permitted' });
			if (decision.status !== 'ineligible') return;
			// Points at the owner, who is the only one who can widen the selection.
			expect(decision.message).toContain("'review'");
			expect(decision.message).toMatch(/worker owner/);
		});

		it('routes the phase past a narrowed enrollment to one that permits it', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-narrow', { enrollment: { allowedPhases: ['implementation'] } }),
				makeCandidate('w-wide'),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'review' }));

			expect(decision).toMatchObject({ status: 'selected', selection: { workerId: 'w-wide' } });
		});

		// Two individually correct refusals must not be conflated: the fix for one is to
		// connect a capable daemon, for the other to widen an enrollment.
		it('prefers the enrollment’s refusal over the machine’s when both appear in the fleet', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-incapable', { supportedPhases: ['implementation'] }),
				makeCandidate('w-not-permitted', { enrollment: { allowedPhases: ['implementation'] } }),
			]);

			const decision = await evaluateDispatchEligibility(gateInput({ phase: 'review' }));

			expect(decision).toMatchObject({ status: 'ineligible', reason: 'phase-not-permitted' });
		});

		it('preserves assignee affinity — a connected worker of another user is never chosen', async () => {
			resolveAssignedUser.mockResolvedValue(assignedTo(ALICE));
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-alice', { ownerUserId: ALICE }),
				makeCandidate('w-bob', { ownerUserId: BOB }),
			]);
			// Bob's worker is the connected one; Alice's is not — the assigned item must
			// still wait for Alice's own worker rather than route to Bob's.
			const isWorkerConnected = (id: string) => id === 'w-bob';

			const decision = await evaluateDispatchEligibility(
				gateInput({ workItem: ASSIGNED_ITEM, pm: PM }),
				{ isWorkerConnected },
			);

			expect(decision).toMatchObject({
				status: 'ineligible',
				reason: 'assignee-worker-unavailable',
			});
		});
	});
});

// Issue #1419 — Resolve problem's agent acts with the selected worker's *owner*'s
// rights, so only a worker owned by a project or installation administrator may take
// it, installation-admin-owned workers first — and a busy one is waited for.
describe('Resolve problem routes by owner privilege (issue #1419)', () => {
	const RESOLVE = { phase: 'resolve-problem', targets: [{ cli: 'claude' }] } as const;
	const resolveInput = (overrides: Partial<DispatchGateInput> = {}) =>
		gateInput({ ...RESOLVE, targets: [...RESOLVE.targets], ...overrides });

	beforeEach(() => {
		listProjectDispatchCandidates.mockReset();
		resolveAssignedUser.mockReset();
		resolveAssignedUser.mockResolvedValue(undefined);
	});

	it('never selects a worker whose owner is below the floor, however early it sits', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-member', { ownerPrivilege: 'none' }),
			makeCandidate('w-admin', { ownerPrivilege: 'projectAdmin' }),
		]);

		expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
			status: 'selected',
			selection: { workerId: 'w-admin' },
		});
	});

	it('waits with its own reason when no worker meets the floor', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-member', { ownerPrivilege: 'none' }),
			makeCandidate('w-contributor', { ownerPrivilege: 'none' }),
		]);

		const decision = await evaluateDispatchEligibility(resolveInput());

		expect(decision).toMatchObject({ status: 'ineligible', reason: 'admin-owned-worker-required' });
		if (decision.status !== 'ineligible') throw new Error('unreachable');
		expect(decision.message).toContain('project administrator');
		expect(decision.message).toContain('installation administrator');
		expect(decision.message).toContain('2 enrolled workers owned by other members were');
	});

	// Issue #1500: the same gate, so Resolve problem is never routed to a logged-out CLI
	// — not even one on the installation-admin tier it would otherwise wait for.
	it('skips a logged-out installation-admin worker for another admin-owned one', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-instance', {
				ownerPrivilege: 'instanceAdmin',
				loggedOutClis: new Set(['claude']),
			}),
			makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
		]);

		expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
			status: 'selected',
			selection: { workerId: 'w-project' },
		});
	});

	it('waits on cli-logged-out when every admin-owned worker is logged out', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-instance', {
				ownerPrivilege: 'instanceAdmin',
				loggedOutClis: new Set(['claude']),
			}),
			makeCandidate('w-project', {
				ownerPrivilege: 'projectAdmin',
				loggedOutClis: new Set(['claude']),
			}),
		]);

		const decision = await evaluateDispatchEligibility(resolveInput());

		expect(decision).toMatchObject({ status: 'ineligible', reason: 'cli-logged-out' });
		if (decision.status !== 'ineligible') throw new Error('unreachable');
		expect(decision.message).toContain("worker 'worker-w-project' (claude)");
	});

	it('prefers an installation-admin-owned worker over an earlier project-admin-owned one', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
			makeCandidate('w-instance', { ownerPrivilege: 'instanceAdmin' }),
		]);

		expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
			status: 'selected',
			selection: { workerId: 'w-instance' },
		});
	});

	it('prefers it with "Shuffle workers" too, whatever the rotation says', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-project', {
				ownerPrivilege: 'projectAdmin',
				enrollment: { lastDispatchedAt: null },
			}),
			makeCandidate('w-instance', {
				ownerPrivilege: 'instanceAdmin',
				enrollment: { lastDispatchedAt: new Date('2026-11-01T00:00:00Z') },
			}),
		]);

		expect(await evaluateDispatchEligibility(resolveInput({ shuffleWorkers: true }))).toMatchObject(
			{ status: 'selected', selection: { workerId: 'w-instance' } },
		);
	});

	it('waits for a busy installation-admin-owned worker instead of a free project-admin one', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-instance', { ownerPrivilege: 'instanceAdmin', activeRuns: 1 }),
			makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
		]);

		const decision = await evaluateDispatchEligibility(resolveInput());

		expect(decision).toMatchObject({ status: 'ineligible', reason: 'instance-admin-worker-busy' });
		if (decision.status !== 'ineligible') throw new Error('unreachable');
		expect(decision.message).toContain("worker 'worker-w-instance'");

		// It frees a slot: the run starts there.
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-instance', { ownerPrivilege: 'instanceAdmin', activeRuns: 0 }),
			makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
		]);
		expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
			status: 'selected',
			selection: { workerId: 'w-instance' },
		});
	});

	describe('falls back to a project-admin-owned worker when no installation-admin one can serve it', () => {
		const fallbacks: [string, Parameters<typeof makeCandidate>[1]][] = [
			['offline', { connected: false }],
			['draining', { drainingSince: new Date('2026-11-01T00:00:00Z') }],
			['holding another repository', { repositories: [OTHER_REPOSITORY] }],
			['not declaring the phase', { supportedPhases: ['implementation'] }],
			['not permitted the phase', { enrollment: { allowedPhases: ['implementation'] } }],
			[
				'without an MCP-capable CLI',
				{ capabilities: ['antigravity'], enrollment: { allowedClis: ['antigravity'] } },
			],
			[
				'cooling on its only CLI',
				{ rateLimitedClis: new Map([['claude', new Date('2026-11-01T12:00:00Z')]]) },
			],
		];
		for (const [label, overrides] of fallbacks) {
			it(`when it is ${label} — even at full capacity`, async () => {
				listProjectDispatchCandidates.mockResolvedValue([
					makeCandidate('w-instance', {
						ownerPrivilege: 'instanceAdmin',
						activeRuns: 1,
						...overrides,
					}),
					makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
				]);

				expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
					status: 'selected',
					selection: { workerId: 'w-project' },
				});
			});
		}

		it('when its transport is not connected to this router', async () => {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-instance', { ownerPrivilege: 'instanceAdmin', activeRuns: 1 }),
				makeCandidate('w-project', { ownerPrivilege: 'projectAdmin' }),
			]);

			expect(
				await evaluateDispatchEligibility(resolveInput(), {
					isWorkerConnected: (id) => id !== 'w-instance',
				}),
			).toMatchObject({ status: 'selected', selection: { workerId: 'w-project' } });
		});
	});

	it('keeps configured order, and the rotation, within a tier', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-first', {
				ownerPrivilege: 'projectAdmin',
				enrollment: { lastDispatchedAt: new Date('2026-11-01T00:00:00Z') },
			}),
			makeCandidate('w-second', {
				ownerPrivilege: 'projectAdmin',
				enrollment: { lastDispatchedAt: null },
			}),
		]);

		expect(await evaluateDispatchEligibility(resolveInput())).toMatchObject({
			selection: { workerId: 'w-first' },
		});
		expect(await evaluateDispatchEligibility(resolveInput({ shuffleWorkers: true }))).toMatchObject(
			{ selection: { workerId: 'w-second' } },
		);
	});

	it('still applies every other rule on top, and says who was not considered', async () => {
		listProjectDispatchCandidates.mockResolvedValue([
			makeCandidate('w-member', { ownerPrivilege: 'none' }),
			makeCandidate('w-admin', {
				ownerPrivilege: 'projectAdmin',
				enrollment: { sharingConsent: false },
			}),
		]);

		const decision = await evaluateDispatchEligibility(resolveInput());

		expect(decision).toMatchObject({ status: 'ineligible', reason: 'missing-consent' });
		if (decision.status !== 'ineligible') throw new Error('unreachable');
		expect(decision.message).toContain(
			'1 enrolled worker owned by another member was not considered for Resolve problem',
		);
	});

	it('leaves every other phase’s selection unchanged', async () => {
		for (const phase of ALL_TRIGGER_PHASES.filter((p) => p !== 'resolve-problem')) {
			listProjectDispatchCandidates.mockResolvedValue([
				makeCandidate('w-member', { ownerPrivilege: 'none' }),
				makeCandidate('w-instance', { ownerPrivilege: 'instanceAdmin' }),
			]);

			expect(await evaluateDispatchEligibility(gateInput({ phase })), phase).toMatchObject({
				status: 'selected',
				selection: { workerId: 'w-member' },
			});
		}
	});
});

describe('preservedWorkerLostTransportExpiredMessage', () => {
	it('names the machine, how long SWARM waited, and both operator actions', () => {
		const message = preservedWorkerLostTransportExpiredMessage('m3_pro_tp', 24 * 60 * 60 * 1000);

		expect(message).toContain("worker 'm3_pro_tp'");
		expect(message).toContain('in the 24 hours since then');
		expect(message).toContain('"Retry now"');
		expect(message).toContain('"Reset & restart"');
		// True whether the machine is still away or reconnected but busy.
		expect(message).not.toContain('without it coming back');
	});

	it('states a long wait in whole hours, even a re-check past the window', () => {
		expect(
			preservedWorkerLostTransportExpiredMessage('w-1', 24 * 60 * 60 * 1000 + 5 * 60 * 1000),
		).toContain('in the 24 hours since then');
	});

	it('states a short wait in minutes', () => {
		expect(preservedWorkerLostTransportExpiredMessage('w-1', 90 * 60 * 1000)).toContain(
			'in the 90 minutes since then',
		);
	});
});
