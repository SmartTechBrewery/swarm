import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
	AllowedClisNotCapableError,
	approveEnrollment,
	deriveWorkerRunState,
	enrollWorker,
	EnrollmentRepositoryMismatchError,
	getDashboardWorkerDetail,
	getEnrollment,
	listDashboardWorkers,
	listOwnerWorkers,
	listProjectRoster,
	listProjectWorkerIdsInOrder,
	listWorkerProjectCapacity,
	moveProjectWorkerOrder,
	setEnrollmentStatus,
	setSharingConsent,
	updateEnrollmentConstraints,
} = vi.hoisted(() => {
	class AllowedClisNotCapableError extends Error {
		constructor(
			public workerId: string,
			public offending: string[],
		) {
			super(`not capable: ${offending.join(', ')}`);
			this.name = 'AllowedClisNotCapableError';
		}
	}
	class EnrollmentRepositoryMismatchError extends Error {
		constructor(
			public workerId: string,
			public declaredRepository: string,
			public projectRepositories: string[],
		) {
			super(`checkout is ${declaredRepository}, project owns ${projectRepositories.join(', ')}`);
			this.name = 'EnrollmentRepositoryMismatchError';
		}
	}
	return {
		AllowedClisNotCapableError,
		EnrollmentRepositoryMismatchError,
		approveEnrollment: vi.fn(),
		deriveWorkerRunState: vi.fn(),
		enrollWorker: vi.fn(),
		getDashboardWorkerDetail: vi.fn(),
		getEnrollment: vi.fn(),
		listDashboardWorkers: vi.fn(),
		listOwnerWorkers: vi.fn(),
		listProjectRoster: vi.fn(),
		listProjectWorkerIdsInOrder: vi.fn(),
		// Issue #1341 — `workers.state`'s per-enrollment capacity read.
		listWorkerProjectCapacity: vi.fn(),
		moveProjectWorkerOrder: vi.fn(),
		setEnrollmentStatus: vi.fn(),
		setSharingConsent: vi.fn(),
		updateEnrollmentConstraints: vi.fn(),
	};
});
const {
	declareWorkerCapabilities,
	getWorker,
	listAllWorkers,
	listWorkersForOwner,
	registerWorker,
	renameWorker,
	requestWorkerUpdate,
	requestWorktreeSweep,
	setWorkerDraining,
} = vi.hoisted(() => ({
	declareWorkerCapabilities: vi.fn(),
	getWorker: vi.fn(),
	// Issue #922 — the installation-wide selection `requestUpdateForInstallation` fans
	// out over, the owner-blind twin of the one below it.
	listAllWorkers: vi.fn(),
	// Issue #921 — the owner-scoped selection `requestUpdateForMine` fans out over.
	listWorkersForOwner: vi.fn(),
	registerWorker: vi.fn(),
	renameWorker: vi.fn(),
	requestWorkerUpdate: vi.fn(),
	// Issue #955 — the sweep twin of the request above, and the one with no draining
	// precondition to enforce.
	requestWorktreeSweep: vi.fn(),
	setWorkerDraining: vi.fn(),
}));
// Issue #972 — the request enqueues a durable dispatch and the mutation publishes
// its wake-up; only the router (the queue's consumer) holds worker sockets.
const { publishWorkerUpdateWakeUp } = vi.hoisted(() => ({
	publishWorkerUpdateWakeUp: vi.fn(),
}));
// Issue #955 — the same split for the sweep, on its own channel.
const { publishWorktreeSweepRequest } = vi.hoisted(() => ({
	publishWorktreeSweepRequest: vi.fn(),
}));
// Issue #921 — the fan-out is its own module with its own suite
// (`tests/unit/api/worker-update-fanout.test.ts`); what this suite owns is the
// authorization and the wire shape the router puts around it.
const { fanOutWorkerUpdate } = vi.hoisted(() => ({ fanOutWorkerUpdate: vi.fn() }));
// Issue #940 — the staged rollout likewise has its own suite
// (`tests/unit/api/worker-update-rollout.test.ts`); the router owns the owner
// scoping, the CONFLICT wording and the serialized wire shape.
const { getInstallationRollout, getRolloutForOwner, startRollout } = vi.hoisted(() => ({
	getInstallationRollout: vi.fn(),
	getRolloutForOwner: vi.fn(),
	startRollout: vi.fn(),
}));
// Issue #1009 — `controlPlaneBuild` serves this process's own build identity to the
// roster's installation-wide update action; the resolver itself memoizes, so the
// suite stubs it rather than driving a real checkout.
const { resolveOwnBuildIdentity } = vi.hoisted(() => ({ resolveOwnBuildIdentity: vi.fn() }));
const { removeWorker } = vi.hoisted(() => ({ removeWorker: vi.fn() }));
const { getMembership, listAccessibleProjectIds, listProjectsForUser } = vi.hoisted(() => ({
	getMembership: vi.fn(),
	listAccessibleProjectIds: vi.fn(),
	// Issue #1311 — `enrollableProjects` reads the role the caller holds on each.
	listProjectsForUser: vi.fn(),
}));
// Issue #799 — `register` resolves its owner and `projectScmProvider` its project
// and that project's SCM provider.
const { findUserByIdentifier, getUserById, listUsers } = vi.hoisted(() => ({
	findUserByIdentifier: vi.fn(),
	// Issue #1010 — `requestUpdateForProject` labels a project's machines one owner at
	// a time, deliberately *not* through the installation-wide read below it.
	getUserById: vi.fn(),
	// Issue #922 — `requestUpdateForInstallation` labels every machine with its owner.
	listUsers: vi.fn(),
}));
const { findProjectByIdFromDb, listAllProjectRecordsFromDb } = vi.hoisted(() => ({
	findProjectByIdFromDb: vi.fn(),
	listAllProjectRecordsFromDb: vi.fn(),
}));
const { requireProjectSCMProviderId } = vi.hoisted(() => ({
	requireProjectSCMProviderId: vi.fn(),
}));
// Issue #1350 — the operator-set cool-down's live read and its extend-only write;
// the upsert's own `WHERE` is pinned by the repository's integration suite.
const { extendWorkerCliRateLimits, listActiveCliRateLimitsForWorkers } = vi.hoisted(() => ({
	extendWorkerCliRateLimits: vi.fn(),
	listActiveCliRateLimitsForWorkers: vi.fn(),
}));

vi.mock('@/identity/worker-enrollment-service.js', async () => ({
	AllowedClisNotCapableError,
	approveEnrollment,
	deriveWorkerRunState,
	enrollWorker,
	EnrollmentRepositoryMismatchError,
	getDashboardWorkerDetail,
	getEnrollment,
	listDashboardWorkers,
	listOwnerWorkers,
	listProjectRoster,
	listProjectWorkerIdsInOrder,
	listWorkerProjectCapacity,
	moveProjectWorkerOrder,
	setEnrollmentStatus,
	setSharingConsent,
	updateEnrollmentConstraints,
	// The router validates the reorder direction with the domain's own enum, so the
	// mock re-exports the real schema rather than a stand-in that could drift from it.
	WorkerOrderDirectionSchema: (
		await vi.importActual<typeof import('@/identity/worker-enrollment.js')>(
			'@/identity/worker-enrollment.js',
		)
	).WorkerOrderDirectionSchema,
}));
vi.mock('@/identity/worker-service.js', () => ({
	declareWorkerCapabilities,
	getWorker,
	listAllWorkers,
	listWorkersForOwner,
	registerWorker,
	renameWorker,
	requestWorkerUpdate,
	requestWorktreeSweep,
	setWorkerDraining,
}));
vi.mock('@/queue/worker-sweeps.js', () => ({ publishWorktreeSweepRequest }));
vi.mock('@/api/worker-update-fanout.js', () => ({ fanOutWorkerUpdate, publishWorkerUpdateWakeUp }));
vi.mock('@/api/worker-update-rollout.js', () => ({
	getInstallationRollout,
	getRolloutForOwner,
	startRollout,
}));
vi.mock('@/db/repositories/workersRepository.js', () => ({ removeWorker }));
vi.mock('@/identity/membership-service.js', () => ({
	getMembership,
	listAccessibleProjectIds,
	listProjectsForUser,
}));
vi.mock('@/db/repositories/usersRepository.js', () => ({
	findUserByIdentifier,
	getUserById,
	listUsers,
}));
// Spread the real modules and override one export each: both are imported
// elsewhere in this router's module graph (`identity/worker-scm-credential.ts`
// reads `requireProjectSCMProviderId` and `findProjectByIdFromDb` too), so a
// factory returning only the stub would leave those imports undefined.
vi.mock('@/db/repositories/projectsRepository.js', async () => ({
	...(await vi.importActual<typeof import('@/db/repositories/projectsRepository.js')>(
		'@/db/repositories/projectsRepository.js',
	)),
	findProjectByIdFromDb,
	listAllProjectRecordsFromDb,
}));
vi.mock('@/db/repositories/workerCliRateLimitsRepository.js', async () => ({
	...(await vi.importActual<typeof import('@/db/repositories/workerCliRateLimitsRepository.js')>(
		'@/db/repositories/workerCliRateLimitsRepository.js',
	)),
	extendWorkerCliRateLimits,
	listActiveCliRateLimitsForWorkers,
}));
vi.mock('@/integrations/scm/registry.js', async () => ({
	...(await vi.importActual<typeof import('@/integrations/scm/registry.js')>(
		'@/integrations/scm/registry.js',
	)),
	requireProjectSCMProviderId,
}));
// Spread-and-override for the same reason as the two above: the router validates
// every update target with this module's real `WorkerUpdateTargetSchema`, so only
// the build resolver is stubbed.
vi.mock('@/lib/build-identity.js', async () => ({
	...(await vi.importActual<typeof import('@/lib/build-identity.js')>('@/lib/build-identity.js')),
	resolveOwnBuildIdentity,
}));

import { workersRouter } from '@/api/routers/workers.js';
import type { ProjectMembership, ProjectRole } from '@/identity/membership.js';
import type { SwarmUser } from '@/identity/schema.js';
import {
	DEFAULT_WORKER_SUPPORTED_PHASES,
	type Worker,
	WorkerCapabilityNotProbedError,
	WorkerCapabilityReductionError,
} from '@/identity/worker.js';
import type { WorkerEnrollment } from '@/identity/worker-enrollment.js';
import { ALL_TRIGGER_PHASES } from '@/triggers/types.js';

const OWNER_ID = '00000000-0000-4000-8000-0000000000aa';
const OTHER_ID = '00000000-0000-4000-8000-0000000000bb';
/** Who asked for an update on a machine's row (issue #922). */
const REQUESTER_ID = OWNER_ID;
const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';

const OWNER_USER: SwarmUser = {
	id: OWNER_ID,
	identifier: 'ada@example.com',
	displayName: 'Ada',
	instanceAdmin: false,
	createdAt: new Date(0),
	updatedAt: new Date(0),
};

const ADMIN_USER: SwarmUser = { ...OWNER_USER, id: OTHER_ID, instanceAdmin: true };

function makeWorker(overrides: Partial<Worker> = {}): Worker {
	const worker: Worker = {
		id: WORKER_ID,
		ownerUserId: OWNER_ID,
		displayName: 'ada-laptop',
		capabilities: ['claude', 'codex'],
		// No declaration (issue #783), so the probe is the effective set.
		probedCapabilities: ['claude'],
		declaredCapabilities: null,
		supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
		repositories: [],
		hostname: null,
		// In the pool (issue #919) unless a case overrides it.
		drainingSince: null,
		// Nobody has asked this machine to update (issue #933).
		update: null,
		version: null,
		worktreeSweep: null,
		build: null,
		supervision: 'unknown',
		createdAt: new Date(0),
		updatedAt: new Date(0),
		...overrides,
	};
	// Keep the two CLI fields in step when a test overrides only `capabilities`.
	return { ...worker, probedCapabilities: overrides.probedCapabilities ?? worker.capabilities };
}

function makeEnrollment(overrides: Partial<WorkerEnrollment> = {}): WorkerEnrollment {
	return {
		id: ENROLLMENT_ID,
		workerId: WORKER_ID,
		projectId: 'p1',
		status: 'pending',
		allowedClis: ['claude'],
		allowedPhases: [...ALL_TRIGGER_PHASES],
		concurrencyAllocation: 1,
		orderIndex: 0,
		lastDispatchedAt: null,
		sharingConsent: false,
		createdAt: new Date(0),
		updatedAt: new Date(0),
		...overrides,
	};
}

function membershipFor(role: ProjectRole, projectId = 'p1'): ProjectMembership {
	return { id: 'm1', projectId, userId: OWNER_ID, role, createdAt: new Date(0) };
}

const owner = workersRouter.createCaller({ user: OWNER_USER });

beforeEach(() => {
	for (const m of [
		approveEnrollment,
		enrollWorker,
		getDashboardWorkerDetail,
		getEnrollment,
		listDashboardWorkers,
		listOwnerWorkers,
		listProjectRoster,
		listProjectWorkerIdsInOrder,
		listWorkerProjectCapacity,
		moveProjectWorkerOrder,
		setEnrollmentStatus,
		setSharingConsent,
		updateEnrollmentConstraints,
		deriveWorkerRunState,
		declareWorkerCapabilities,
		getWorker,
		registerWorker,
		renameWorker,
		requestWorkerUpdate,
		requestWorktreeSweep,
		setWorkerDraining,
		listWorkersForOwner,
		fanOutWorkerUpdate,
		startRollout,
		getRolloutForOwner,
		getInstallationRollout,
		publishWorkerUpdateWakeUp,
		publishWorktreeSweepRequest,
		removeWorker,
		getMembership,
		listAccessibleProjectIds,
		listProjectsForUser,
		listAllProjectRecordsFromDb,
		findUserByIdentifier,
		getUserById,
		listUsers,
		listAllWorkers,
		findProjectByIdFromDb,
		requireProjectSCMProviderId,
		resolveOwnBuildIdentity,
		extendWorkerCliRateLimits,
		listActiveCliRateLimitsForWorkers,
	]) {
		m.mockReset();
	}
	// Every project-scoped list read resolves the project's worker order (issue
	// #750); a suite that asserts on ordering states its own.
	listProjectWorkerIdsInOrder.mockResolvedValue([]);
	// An idle machine unless a case says otherwise — `workers.remove` reads this to
	// decide whether the machine is mid-run (issue #789).
	deriveWorkerRunState.mockResolvedValue({ busy: false, currentRunId: null });
	removeWorker.mockResolvedValue(true);
	// Nobody else on the installation unless a case seeds one (issue #922).
	listUsers.mockResolvedValue([]);
	listAllWorkers.mockResolvedValue([]);
});

describe('workers.list (installation roster, issue #133)', () => {
	it('passes unrestricted scope for an instanceAdmin', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([]);

		await admin.list();

		expect(listDashboardWorkers).toHaveBeenCalledWith(null);
		// Layer-1 override: an admin's scope never needs a membership lookup.
		expect(listAccessibleProjectIds).not.toHaveBeenCalled();
	});

	// issue #647 — the installation-wide roster is an operator's view of the whole
	// instance (it includes un-enrolled machines), so an ordinary worker owner is
	// denied it outright rather than served a membership-filtered subset. Their
	// project-scoped roster is the suite below.
	it('denies the installation-wide roster to an ordinary user, without querying', async () => {
		await expect(owner.list()).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
		expect(listDashboardWorkers).not.toHaveBeenCalled();
		// The gate is the installation role alone — no membership read at all.
		expect(listAccessibleProjectIds).not.toHaveBeenCalled();
	});

	// Issue #925 — `list` spreads the assembled service view, so the build fields need
	// no mapping here; what this pins is that nothing strips them on the way out, and
	// that the roster payload stays free of the installation-wide comparand.
	it('passes the declared build and the server’s verdict through, without the comparand', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([
			{
				workerId: WORKER_ID,
				displayName: 'ada-laptop',
				lastSeenAt: null,
				rateLimits: [],
				loginRequiredClis: [],
				build: { commit: 'b'.repeat(40), dirty: true },
				buildIsCurrent: false,
			},
		]);

		const [row] = await admin.list();

		expect(row.build).toEqual({ commit: 'b'.repeat(40), dirty: true });
		expect(row.buildIsCurrent).toBe(false);
		expect(row).not.toHaveProperty('controlPlaneBuild');
	});

	it('serializes last-seen to an ISO string (and keeps null for a never-connected worker)', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		// Named `a`/`b` so the ordering the unscoped list applies (issue #808) leaves
		// them in this sequence — this test is about the timestamp, not the sort.
		listDashboardWorkers.mockResolvedValue([
			{
				workerId: WORKER_ID,
				displayName: 'a',
				lastSeenAt: new Date('2026-07-01T12:00:00.000Z'),
				rateLimits: [],
				loginRequiredClis: [],
			},
			{ workerId: 'w2', displayName: 'b', lastSeenAt: null, rateLimits: [], loginRequiredClis: [] },
		]);

		const rows = await admin.list();

		expect(rows[0].lastSeenAt).toBe('2026-07-01T12:00:00.000Z');
		expect(rows[1].lastSeenAt).toBeNull();
	});
});

/**
 * A roster row as `listDashboardWorkers` returns it, reduced to the fields
 * ordering reads: the machine's own name and its owner identity. Both labels
 * default off the ids, so a test that only cares *whose* a machine is invents
 * nothing; `labels` overrides them where the alphabetical rules are the subject.
 */
function rosterRow(
	workerId: string,
	ownerUserId: string | null,
	labels: { name?: string; ownerName?: string; ownerIdentifier?: string } = {},
) {
	return {
		workerId,
		displayName: labels.name ?? workerId,
		lastSeenAt: null,
		// Cooling on nothing (issue #988) — the roster carries the list so `swarm
		// workers list` can mark a machine, and the router serializes it per row.
		rateLimits: [],
		loginRequiredClis: [],
		owner: ownerUserId
			? {
					userId: ownerUserId,
					identifier: labels.ownerIdentifier ?? `${ownerUserId}@example.com`,
					displayName: labels.ownerName ?? ownerUserId,
				}
			: null,
	};
}

const THIRD_ID = '00000000-0000-4000-8000-0000000000cc';
const FOURTH_ID = '00000000-0000-4000-8000-0000000000dd';

describe('workers.list ordering — viewer first, then grouped by owner (issues #657, #808)', () => {
	it('lists the caller’s workers first, in the read model’s own order', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		// The viewer's two machines are deliberately *not* alphabetical: their group
		// keeps the order #657 shipped, which is the one an operator already knows.
		listDashboardWorkers.mockResolvedValue([
			rosterRow('other-1', OWNER_ID),
			rosterRow('mine-zulu', OTHER_ID),
			rosterRow('other-2', OWNER_ID),
			rosterRow('mine-alpha', OTHER_ID),
		]);

		const rows = await admin.list();

		expect(rows.map((row) => row.workerId)).toEqual([
			'mine-zulu',
			'mine-alpha',
			'other-1',
			'other-2',
		]);
	});

	// The point of issue #808: the remaining machines arrive interleaved in
	// registration order, and an operator scanning for one teammate's machines
	// should not have to read the whole roster to find them.
	it('groups every other owner’s machines contiguously, owners and machines alphabetical', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([
			rosterRow('w1', THIRD_ID, { name: 'zeta', ownerName: 'Cleo' }),
			rosterRow('w2', OWNER_ID, { name: 'delta', ownerName: 'Ada' }),
			rosterRow('w3', THIRD_ID, { name: 'alpha', ownerName: 'Cleo' }),
			rosterRow('w4', FOURTH_ID, { name: 'omega', ownerName: 'Bram' }),
			rosterRow('w5', OWNER_ID, { name: 'beta', ownerName: 'Ada' }),
		]);

		const rows = await admin.list();

		expect(rows.map((row) => row.displayName)).toEqual([
			// Ada's, alphabetical …
			'beta',
			'delta',
			// … then Bram's …
			'omega',
			// … then Cleo's, also alphabetical.
			'alpha',
			'zeta',
		]);
	});

	// Display names are not unique; the identifier is, so a collision resolves to a
	// fixed order rather than to whichever machine happened to register first.
	it('breaks a shared owner display name on the owner’s unique identifier', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([
			rosterRow('w1', THIRD_ID, { ownerName: 'Alex', ownerIdentifier: 'alex.zhu@example.com' }),
			rosterRow('w2', FOURTH_ID, { ownerName: 'Alex', ownerIdentifier: 'alex.ng@example.com' }),
		]);

		const rows = await admin.list();

		expect(rows.map((row) => row.workerId)).toEqual(['w2', 'w1']);
	});

	it('uses case-sensitive identifier collation after a case-insensitive name tie', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		// Deliberately reverse the final order: base collation considers these
		// identifiers equal, so retaining their source order would be incorrect.
		listDashboardWorkers.mockResolvedValue([
			rosterRow('capitalized', THIRD_ID, {
				ownerName: 'Alex',
				ownerIdentifier: 'Alex@example.com',
			}),
			rosterRow('lowercase', FOURTH_ID, {
				ownerName: 'Alex',
				ownerIdentifier: 'alex@example.com',
			}),
		]);

		const rows = await admin.list();

		expect(rows.map((row) => row.workerId)).toEqual(['lowercase', 'capitalized']);
	});

	it('sorts a row whose owner no longer resolves last, after every owner group', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		// The ownerless rows are still not the viewer's, whose own user row resolved
		// to authenticate the request — and they have no label to alphabetise by, so
		// they go last as their own run rather than among owners they are not part of.
		listDashboardWorkers.mockResolvedValue([
			rosterRow('orphan-b', null),
			rosterRow('w1', OWNER_ID, { name: 'zeta', ownerName: 'Zoë' }),
			rosterRow('orphan-a', null),
			rosterRow('w2', OWNER_ID, { name: 'alpha', ownerName: 'Zoë' }),
		]);

		const rows = await admin.list();

		expect(rows.map((row) => row.workerId)).toEqual(['w2', 'w1', 'orphan-a', 'orphan-b']);
	});

	// Issue #750 — viewer-first is now the *global* list's rule alone: a project has a
	// configured order that the dispatch gate also schedules by, and showing every
	// operator a different sequence from that one would misdescribe the project.
	it('does not apply to a project-scoped roster, which follows the project order', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		listProjectWorkerIdsInOrder.mockResolvedValue(['other-1', 'mine-1']);
		listDashboardWorkers.mockResolvedValue([
			rosterRow('mine-1', OWNER_ID),
			rosterRow('other-1', OTHER_ID),
		]);

		const rows = await owner.list({ projectId: 'p1' });

		expect(rows.map((row) => row.workerId)).toEqual(['other-1', 'mine-1']);
	});
});

// Issue #750 — the project's persisted worker order is what its Workers tab shows,
// so an operator reads the same sequence the dispatch gate prefers.
describe('workers.list ordering — the project’s configured order (issue #750)', () => {
	it('returns a project-scoped roster in the persisted order', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		listProjectWorkerIdsInOrder.mockResolvedValue(['w3', 'w1', 'w2']);
		listDashboardWorkers.mockResolvedValue([
			rosterRow('w1', OTHER_ID),
			rosterRow('w2', OTHER_ID),
			rosterRow('w3', OTHER_ID),
		]);

		const rows = await owner.list({ projectId: 'p1' });

		expect(rows.map((row) => row.workerId)).toEqual(['w3', 'w1', 'w2']);
		expect(listProjectWorkerIdsInOrder).toHaveBeenCalledWith('p1');
	});

	it('does not read a project order for the unscoped installation roster', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([]);

		await admin.list();

		expect(listProjectWorkerIdsInOrder).not.toHaveBeenCalled();
	});
});

describe('workers.list scoped to one project (issue #574)', () => {
	it('runs the project roster’s own access rule and scopes to that project alone', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		listDashboardWorkers.mockResolvedValue([]);

		await owner.list({ projectId: 'p1' });

		expect(listDashboardWorkers).toHaveBeenCalledWith(['p1']);
		// The cross-project scope is not consulted at all — this read is the
		// project's roster, not a filtered view of the installation's.
		expect(listAccessibleProjectIds).not.toHaveBeenCalled();
	});

	it('denies a non-member with NOT_FOUND, hiding the roster and the project', async () => {
		getMembership.mockResolvedValue(undefined);

		await expect(owner.list({ projectId: 'p1' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(listDashboardWorkers).not.toHaveBeenCalled();
	});

	// The visibility issue #647 preserves: narrowing the *installation-wide* roster
	// to instance admins leaves a worker owner's per-project roster untouched.
	it('still serves a non-admin contributor the roster of a project they are enrolled in', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		listDashboardWorkers.mockResolvedValue([
			{
				workerId: WORKER_ID,
				lastSeenAt: new Date('2026-07-01T12:00:00.000Z'),
				rateLimits: [],
				loginRequiredClis: [],
			},
		]);

		const rows = await owner.list({ projectId: 'p1' });

		expect(rows).toEqual([
			{
				workerId: WORKER_ID,
				lastSeenAt: '2026-07-01T12:00:00.000Z',
				drainingSince: null,
				rateLimits: [],
				loginRequiredClis: [],
				update: null,
			},
		]);
	});

	it('scopes an instanceAdmin too, so un-enrolled machines stay off a project tab', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([]);

		await admin.list({ projectId: 'p1' });

		expect(listDashboardWorkers).toHaveBeenCalledWith(['p1']);
		expect(listDashboardWorkers).not.toHaveBeenCalledWith(null);
	});
});

describe('workers.state (dispatch state per worker, issue #1341)', () => {
	const CAPACITY = [
		{
			projectId: 'p1',
			status: 'approved',
			isRoutable: true,
			concurrencyAllocation: 2,
			activeRuns: 1,
		},
	];

	beforeEach(() => {
		listWorkerProjectCapacity.mockResolvedValue(CAPACITY);
	});

	it('serves a contributor their project’s workers, with capacity read in that scope alone', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		listDashboardWorkers.mockResolvedValue([
			{
				...rosterRow(WORKER_ID, OTHER_ID, { name: 'ada-laptop' }),
				connection: 'online',
				lastSeenAt: new Date('2026-07-01T12:00:00.000Z'),
				drainingSince: new Date('2026-07-01T11:00:00.000Z'),
				currentRun: null,
				build: { commit: 'b'.repeat(40), dirty: false },
			},
		]);

		const rows = await owner.state({ projectId: 'p1' });

		expect(listDashboardWorkers).toHaveBeenCalledWith(['p1']);
		expect(listWorkerProjectCapacity).toHaveBeenCalledWith(WORKER_ID, ['p1']);
		// Narrowed to the dispatch-state fields — nothing else the roster row carries.
		expect(rows).toEqual([
			{
				workerId: WORKER_ID,
				displayName: 'ada-laptop',
				owner: {
					userId: OTHER_ID,
					identifier: `${OTHER_ID}@example.com`,
					displayName: OTHER_ID,
				},
				connection: 'online',
				lastSeenAt: '2026-07-01T12:00:00.000Z',
				draining: true,
				drainingSince: '2026-07-01T11:00:00.000Z',
				currentRun: null,
				enrollments: CAPACITY,
			},
		]);
	});

	it('denies a non-member with NOT_FOUND, reading nothing', async () => {
		getMembership.mockResolvedValue(undefined);

		await expect(owner.state({ projectId: 'p1' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND', message: 'Project with ID "p1" not found' }),
		);
		expect(listDashboardWorkers).not.toHaveBeenCalled();
		expect(listWorkerProjectCapacity).not.toHaveBeenCalled();
	});

	it('denies the installation-wide state to an ordinary user', async () => {
		await expect(owner.state()).rejects.toThrowError(
			expect.objectContaining({ code: 'FORBIDDEN' }),
		);
		expect(listDashboardWorkers).not.toHaveBeenCalled();
	});

	it('serves an instanceAdmin the whole installation, unscoped', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listDashboardWorkers.mockResolvedValue([rosterRow(WORKER_ID, OTHER_ID)]);

		const [row] = await admin.state();

		expect(listDashboardWorkers).toHaveBeenCalledWith(null);
		expect(listWorkerProjectCapacity).toHaveBeenCalledWith(WORKER_ID, null);
		expect(row.draining).toBe(false);
		expect(row.drainingSince).toBeNull();
	});
});

describe('workers.getById (worker detail, issue #477)', () => {
	/** The service view the router decorates — only the fields this suite asserts on. */
	function detailView(overrides: Record<string, unknown> = {}) {
		return {
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			ownerUserId: OWNER_ID,
			lastSeenAt: new Date('2026-07-01T12:00:00.000Z'),
			// Issue #977 — the service's own scope filtering has already run, so the
			// default here is a machine nobody has asked.
			// Cooling on nothing (issue #988), the default a machine is in.
			rateLimits: [],
			loginRequiredClis: [],
			enrollments: [{ enrollmentId: ENROLLMENT_ID, projectId: 'p1', status: 'active' }],
			...overrides,
		};
	}

	it('scopes the read exactly like the list, and serializes last-seen to ISO', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getDashboardWorkerDetail.mockResolvedValue(detailView());
		getMembership.mockResolvedValue(membershipFor('contributor'));

		const detail = await owner.getById({ workerId: WORKER_ID });

		expect(getDashboardWorkerDetail).toHaveBeenCalledWith(WORKER_ID, ['p1'], OWNER_ID);
		expect(detail.lastSeenAt).toBe('2026-07-01T12:00:00.000Z');
	});

	// Issue #925 — the detail procedure carries the comparand the roster row's verdict
	// was reached against, which is the one build fact `list` deliberately omits.
	it('carries the control plane’s own build beside the worker’s, unlike the list', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getDashboardWorkerDetail.mockResolvedValue(
			detailView({
				build: { commit: 'b'.repeat(40), dirty: false },
				buildIsCurrent: false,
				controlPlaneBuild: { commit: 'a'.repeat(40), dirty: false },
			}),
		);
		getMembership.mockResolvedValue(membershipFor('contributor'));

		const detail = await owner.getById({ workerId: WORKER_ID });

		expect(detail.build).toEqual({ commit: 'b'.repeat(40), dirty: false });
		expect(detail.buildIsCurrent).toBe(false);
		expect(detail.controlPlaneBuild).toEqual({ commit: 'a'.repeat(40), dirty: false });
	});

	// Issue #1503 — the machine's live logged-out CLIs reach the wire with ISO
	// instants and no per-record `workerId` or `projectId`, and as `[]` when there
	// are none.
	it('serializes the machine’s logged-out CLIs, and an empty list when there are none', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getMembership.mockResolvedValue(membershipFor('contributor'));
		getDashboardWorkerDetail.mockResolvedValueOnce(
			detailView({
				loginRequiredClis: [
					{
						workerId: WORKER_ID,
						cli: 'claude',
						observedAt: new Date('2026-07-01T11:00:00.000Z'),
						lastObservedAt: new Date('2026-07-01T11:30:00.000Z'),
						detail: 'exited with code 1 (authentication failed)',
						// Read-model only (review of #1506): never on the wire.
						projectId: 'p1',
					},
				],
			}),
		);

		const detail = await owner.getById({ workerId: WORKER_ID });

		expect(detail.loginRequiredClis).toEqual([
			{
				cli: 'claude',
				observedAt: '2026-07-01T11:00:00.000Z',
				lastObservedAt: '2026-07-01T11:30:00.000Z',
				detail: 'exited with code 1 (authentication failed)',
			},
		]);

		getDashboardWorkerDetail.mockResolvedValueOnce(detailView());
		expect((await owner.getById({ workerId: WORKER_ID })).loginRequiredClis).toEqual([]);
	});

	it('is NOT_FOUND for a worker the viewer may not see, exactly like a missing one', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getDashboardWorkerDetail.mockResolvedValue(null);

		await expect(owner.getById({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
	});

	it('reports the owner as able to change the owner-controlled values', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getDashboardWorkerDetail.mockResolvedValue(detailView());
		getMembership.mockResolvedValue(membershipFor('contributor'));

		const detail = await owner.getById({ workerId: WORKER_ID });

		expect(detail.viewerIsOwner).toBe(true);
	});

	it('reports another user as unable to, so no owner control is offered', async () => {
		const other = workersRouter.createCaller({ user: { ...OWNER_USER, id: OTHER_ID } });
		listAccessibleProjectIds.mockResolvedValue(['p1']);
		getDashboardWorkerDetail.mockResolvedValue(detailView());
		getMembership.mockResolvedValue(membershipFor('contributor'));

		const detail = await other.getById({ workerId: WORKER_ID });

		expect(detail.viewerIsOwner).toBe(false);
	});

	it('does not treat an instanceAdmin as owner-capable — no override on the owner-controlled values', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getDashboardWorkerDetail.mockResolvedValue(detailView());

		const detail = await admin.getById({ workerId: WORKER_ID });

		expect(detail.viewerIsOwner).toBe(false);
		// viewerCanAdminister is a *project*-role flag, unaffected: an instanceAdmin
		// still administers every project (mayAccessProject's own override), with
		// no membership lookup needed for it.
		expect(getMembership).not.toHaveBeenCalled();
		expect(detail.enrollments[0].viewerCanAdminister).toBe(true);
	});

	it('reports approve/suspend capability per project, from the same role check the mutations run', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p1', 'p2']);
		getDashboardWorkerDetail.mockResolvedValue(
			detailView({
				enrollments: [
					{ enrollmentId: ENROLLMENT_ID, projectId: 'p1', status: 'pending' },
					{ enrollmentId: 'e2', projectId: 'p2', status: 'active' },
				],
			}),
		);
		getMembership.mockImplementation(async (_userId: string, projectId: string) =>
			projectId === 'p1' ? membershipFor('projectAdmin', 'p1') : membershipFor('member', 'p2'),
		);

		const detail = await owner.getById({ workerId: WORKER_ID });

		expect(detail.enrollments.map((enrollment) => enrollment.viewerCanAdminister)).toEqual([
			true,
			false,
		]);
	});
});

// Issue #1009 — the same value `getById` carries per worker, served on its own for a
// surface that holds a roster rather than one machine.
describe('workers.controlPlaneBuild (issue #1009)', () => {
	it('answers this process’s own build', async () => {
		resolveOwnBuildIdentity.mockResolvedValue({ commit: 'a'.repeat(40), dirty: false });

		await expect(owner.controlPlaneBuild()).resolves.toEqual({
			build: { commit: 'a'.repeat(40), dirty: false },
		});
	});

	// The same "no answer" every other reader of this build takes — never a guessed
	// ref, which would move a machine on a guess.
	it('answers null when the control plane cannot read its own build', async () => {
		resolveOwnBuildIdentity.mockResolvedValue(undefined);

		await expect(owner.controlPlaneBuild()).resolves.toEqual({ build: null });
	});

	// A commit id rather than a secret, and already served to any viewer of any
	// worker detail page — so a session is the whole gate.
	it('needs no installation role', async () => {
		resolveOwnBuildIdentity.mockResolvedValue({ commit: 'c'.repeat(40), dirty: true });
		const nonAdmin = workersRouter.createCaller({ user: { ...OWNER_USER, instanceAdmin: false } });

		await expect(nonAdmin.controlPlaneBuild()).resolves.toEqual({
			build: { commit: 'c'.repeat(40), dirty: true },
		});
	});
});

// Issue #799 — the network equivalent of `swarm workers register`, and the one
// procedure in the tree that returns a secret.
describe('workers.register (issue #799)', () => {
	const REGISTERED = { worker: makeWorker(), credential: 'one-time-worker-credential' };

	it('registers a machine for the caller themselves and returns the one-time credential', async () => {
		findUserByIdentifier.mockResolvedValue(OWNER_USER);
		registerWorker.mockResolvedValue(REGISTERED);

		const result = await owner.register({
			ownerIdentifier: 'ada@example.com',
			displayName: 'ada-laptop',
			capabilities: ['claude'],
		});

		expect(result).toBe(REGISTERED);
		expect(registerWorker).toHaveBeenCalledWith({
			ownerUserId: OWNER_ID,
			displayName: 'ada-laptop',
			capabilities: ['claude'],
		});
	});

	// Registering a machine for somebody else is an installation-administration act,
	// matching how `swarm workers register <owner-identifier>` is used today.
	it('lets an instanceAdmin register for another owner', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		findUserByIdentifier.mockResolvedValue(OWNER_USER);
		registerWorker.mockResolvedValue(REGISTERED);

		await admin.register({
			ownerIdentifier: 'ada@example.com',
			displayName: 'ada-laptop',
			capabilities: ['claude'],
		});

		expect(registerWorker).toHaveBeenCalledWith(expect.objectContaining({ ownerUserId: OWNER_ID }));
	});

	it('refuses a non-admin acting for another owner, registering nothing', async () => {
		findUserByIdentifier.mockResolvedValue({ ...OWNER_USER, id: OTHER_ID });

		await expect(
			owner.register({
				ownerIdentifier: 'grace@example.com',
				displayName: 'grace-laptop',
				capabilities: ['claude'],
			}),
		).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
		expect(registerWorker).not.toHaveBeenCalled();
	});

	// The FORBIDDEN precedes the owner NOT_FOUND deliberately, so a caller who may
	// not register for others cannot use this as a "does this identifier exist?"
	// oracle on an internet-exposed mount.
	it('answers a non-admin identically whether or not the named owner exists', async () => {
		findUserByIdentifier.mockResolvedValue(undefined);

		await expect(
			owner.register({
				ownerIdentifier: 'nobody@example.com',
				displayName: 'ghost',
				capabilities: ['claude'],
			}),
		).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
		expect(registerWorker).not.toHaveBeenCalled();
	});

	it('gives an instanceAdmin the honest NOT_FOUND for an unknown identifier', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		findUserByIdentifier.mockResolvedValue(undefined);

		await expect(
			admin.register({
				ownerIdentifier: 'nobody@example.com',
				displayName: 'ghost',
				capabilities: ['claude'],
			}),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(registerWorker).not.toHaveBeenCalled();
	});

	it('translates a duplicate (owner, displayName) to CONFLICT', async () => {
		findUserByIdentifier.mockResolvedValue(OWNER_USER);
		registerWorker.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));

		await expect(
			owner.register({
				ownerIdentifier: 'ada@example.com',
				displayName: 'ada-laptop',
				capabilities: ['claude'],
			}),
		).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
	});

	it('rejects an empty capability set before it reaches the service', async () => {
		findUserByIdentifier.mockResolvedValue(OWNER_USER);

		await expect(
			owner.register({
				ownerIdentifier: 'ada@example.com',
				displayName: 'ada-laptop',
				// `WorkerCapabilitiesSchema` is non-empty at the type level too, so an
				// empty set only ever arrives from a client tRPC never typed — which is
				// exactly the hand-rolled CLI client this mount exists for.
				capabilities: [] as unknown as ['claude'],
			}),
		).rejects.toThrow();
		expect(registerWorker).not.toHaveBeenCalled();
	});
});

describe('workers.listMine (owner self-service)', () => {
	it('returns only the caller’s own workers', async () => {
		const views = [{ workerId: WORKER_ID, displayName: 'ada-laptop', rateLimits: [] }];
		listOwnerWorkers.mockResolvedValue(views);

		// Content rather than identity: since issue #988 the procedure serializes each
		// row's cool-downs on the way out, exactly as `list` does, so it answers a new
		// array. Everything else is passed through untouched.
		await expect(owner.listMine()).resolves.toEqual(views);
		expect(listOwnerWorkers).toHaveBeenCalledWith(OWNER_ID);
	});

	// Issue #988: `swarm workers list` reads this procedure for the caller's own
	// machines and `workers.list` for anyone else's, so both must hand the CLI one
	// cool-down shape — ISO instants, and no redundant `workerId` per record.
	it('serializes a cooling machine’s records exactly as the installation roster does', async () => {
		listOwnerWorkers.mockResolvedValue([
			{
				workerId: WORKER_ID,
				displayName: 'ada-laptop',
				rateLimits: [
					{
						workerId: WORKER_ID,
						cli: 'claude',
						expiresAt: new Date('2026-07-01T18:00:00.000Z'),
						observedAt: new Date('2026-07-01T12:00:00.000Z'),
						resetHint: 'resets at 6pm',
					},
				],
			},
		]);

		const [row] = await owner.listMine();

		expect(row.rateLimits).toEqual([
			{
				cli: 'claude',
				expiresAt: '2026-07-01T18:00:00.000Z',
				observedAt: '2026-07-01T12:00:00.000Z',
				resetHint: 'resets at 6pm',
			},
		]);
	});
});

// Issue #1311: the project picker `swarm-worker setup` offers over the operator API,
// where `projects.*` is not mounted. It must list exactly what `projects.listMine`
// lists to the same caller, and nothing but id + name + role.
describe('workers.enrollableProjects', () => {
	const PROJECTS = [
		{ id: 'p1', name: 'Alpha', repo: 'acme/alpha', repoRoot: '/srv/alpha' },
		{ id: 'p2', name: 'Beta', repo: 'acme/beta', repoRoot: '/srv/beta' },
	];

	beforeEach(() => {
		listAllProjectRecordsFromDb.mockResolvedValue(PROJECTS);
		listProjectsForUser.mockResolvedValue([]);
	});

	it('lists a member’s own projects with the role they hold, and only those', async () => {
		listAccessibleProjectIds.mockResolvedValue(['p2']);
		listProjectsForUser.mockResolvedValue([membershipFor('member', 'p2')]);

		await expect(owner.enrollableProjects()).resolves.toEqual([
			{ id: 'p2', name: 'Beta', role: 'member' },
		]);
		expect(listAccessibleProjectIds).toHaveBeenCalledWith(OWNER_ID);
	});

	it('lists nothing for a caller who is a member of no project', async () => {
		listAccessibleProjectIds.mockResolvedValue([]);

		await expect(owner.enrollableProjects()).resolves.toEqual([]);
	});

	it('lists every project for an instanceAdmin, with no invented role', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });

		await expect(admin.enrollableProjects()).resolves.toEqual([
			{ id: 'p1', name: 'Alpha', role: null },
			{ id: 'p2', name: 'Beta', role: null },
		]);
		expect(listAccessibleProjectIds).not.toHaveBeenCalled();
	});
});

describe('workers.roster (project-scoped read)', () => {
	// The guard on issue #899's blast radius: `projectScmProvider` next door now
	// separates "no such project" from "not a member", and its sibling here must not
	// — so the message is pinned, not just the code.
	it('denies a non-member with NOT_FOUND, hiding existence', async () => {
		getMembership.mockResolvedValue(undefined);

		await expect(owner.roster({ projectId: 'p1' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'NOT_FOUND',
				message: 'Project with ID "p1" not found',
			}),
		);
		expect(listProjectRoster).not.toHaveBeenCalled();
	});

	it('lets a contributor read the roster', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		const roster = [{ workerId: WORKER_ID }];
		listProjectRoster.mockResolvedValue(roster);

		await expect(owner.roster({ projectId: 'p1' })).resolves.toBe(roster);
		expect(listProjectRoster).toHaveBeenCalledWith('p1');
	});
});

// Issue #799 — the one project fact a DB-free `register-and-enroll` cannot work
// out for itself, since the operator SCM credential is stored per provider.
describe('workers.projectScmProvider (issue #799)', () => {
	const PROJECT = { id: 'p1', scm: 'bitbucket' } as never;

	it('returns the provider the project’s own lookup resolves, for a contributor', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		findProjectByIdFromDb.mockResolvedValue(PROJECT);
		requireProjectSCMProviderId.mockReturnValue('bitbucket');

		await expect(owner.projectScmProvider({ projectId: 'p1' })).resolves.toEqual({
			providerId: 'bitbucket',
		});
		expect(requireProjectSCMProviderId).toHaveBeenCalledWith(PROJECT);
	});

	// Issue #899 — the carve-out. A non-member of a project that *is* there gets the
	// membership answer and the command that fixes it, not the roster's
	// existence-hiding NOT_FOUND. Costs one project row read, which is the trade.
	it('tells a non-member of a real project it is the membership that is missing', async () => {
		getMembership.mockResolvedValue(undefined);
		findProjectByIdFromDb.mockResolvedValue(PROJECT);

		await expect(owner.projectScmProvider({ projectId: 'p1' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'FORBIDDEN',
				message: expect.stringContaining('swarm members add p1 ada@example.com'),
			}),
		);
		expect(requireProjectSCMProviderId).not.toHaveBeenCalled();
	});

	it('is NOT_FOUND for a project row that does not exist', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		findProjectByIdFromDb.mockResolvedValue(undefined);

		await expect(admin.projectScmProvider({ projectId: 'gone' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requireProjectSCMProviderId).not.toHaveBeenCalled();
	});

	// …and the same honest NOT_FOUND for an ordinary non-member, whose message is
	// kept byte-identical because it is the half the operator can now trust.
	it('is NOT_FOUND for a non-member naming an id no project carries', async () => {
		getMembership.mockResolvedValue(undefined);
		findProjectByIdFromDb.mockResolvedValue(undefined);

		await expect(owner.projectScmProvider({ projectId: 'gone' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'NOT_FOUND',
				message: 'Project with ID "gone" not found',
			}),
		);
	});

	// The acceptance criterion of issue #899, as one test: the same caller, the two
	// causes, and a caller-visible signal that actually differs. Written together so
	// a change that re-collapses them fails here rather than in two places at once.
	it('gives one caller two different signals for the two causes', async () => {
		getMembership.mockResolvedValue(undefined);

		findProjectByIdFromDb.mockResolvedValue(PROJECT);
		const notAMember = await owner.projectScmProvider({ projectId: 'p1' }).catch((e) => e);

		findProjectByIdFromDb.mockResolvedValue(undefined);
		const noSuchProject = await owner.projectScmProvider({ projectId: 'p1' }).catch((e) => e);

		expect(notAMember.code).toBe('FORBIDDEN');
		expect(noSuchProject.code).toBe('NOT_FOUND');
		expect(notAMember.message).not.toBe(noSuchProject.message);
		expect(notAMember.message).toContain('members add');
		expect(noSuchProject.message).not.toContain('members add');
	});

	// The lookup's three throws already name the project and what it asked for, so
	// the message travels verbatim: the project's configuration is what has to
	// change, not the request.
	it('surfaces an unresolvable provider as PRECONDITION_FAILED with the message verbatim', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));
		findProjectByIdFromDb.mockResolvedValue(PROJECT);
		requireProjectSCMProviderId.mockImplementation(() => {
			throw new Error("Cannot resolve the SCM provider for project 'p1': it selects 'bitbucket'");
		});

		await expect(owner.projectScmProvider({ projectId: 'p1' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'PRECONDITION_FAILED',
				message: "Cannot resolve the SCM provider for project 'p1': it selects 'bitbucket'",
			}),
		);
	});
});

describe('workers.approveEnrollment (projectAdmin only)', () => {
	it('is NOT_FOUND for an unknown enrollment', async () => {
		getEnrollment.mockResolvedValue(undefined);

		await expect(owner.approveEnrollment({ enrollmentId: ENROLLMENT_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(approveEnrollment).not.toHaveBeenCalled();
	});

	it('hides the enrollment from a non-member of its project (NOT_FOUND)', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getMembership.mockResolvedValue(undefined);

		await expect(owner.approveEnrollment({ enrollmentId: ENROLLMENT_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(approveEnrollment).not.toHaveBeenCalled();
	});

	it('forbids a contributor from approving', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getMembership.mockResolvedValue(membershipFor('contributor'));

		await expect(owner.approveEnrollment({ enrollmentId: ENROLLMENT_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'FORBIDDEN' }),
		);
		expect(approveEnrollment).not.toHaveBeenCalled();
	});

	it('lets a projectAdmin approve', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		approveEnrollment.mockResolvedValue(makeEnrollment({ status: 'active' }));

		const result = await owner.approveEnrollment({ enrollmentId: ENROLLMENT_ID });
		expect(result.status).toBe('active');
		expect(approveEnrollment).toHaveBeenCalledWith(ENROLLMENT_ID);
	});
});

describe('workers.setStatus (projectAdmin revoke/reactivate)', () => {
	it('forbids a contributor from suspending an enrollment', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment({ status: 'active' }));
		getMembership.mockResolvedValue(membershipFor('contributor'));

		await expect(
			owner.setStatus({ enrollmentId: ENROLLMENT_ID, status: 'suspended' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
		expect(setEnrollmentStatus).not.toHaveBeenCalled();
	});

	it('lets a projectAdmin suspend (revoke) an enrollment', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment({ status: 'active' }));
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		setEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		const result = await owner.setStatus({ enrollmentId: ENROLLMENT_ID, status: 'suspended' });
		expect(result.status).toBe('suspended');
		expect(setEnrollmentStatus).toHaveBeenCalledWith(ENROLLMENT_ID, 'suspended');
	});
});

// Issue #750 — reordering is a project administrator's act, gated exactly like
// approval and suspension, and existence-hiding the same way.
describe('workers.reorderProjectWorker (projectAdmin only)', () => {
	const reorder = { projectId: 'p1', workerId: WORKER_ID, direction: 'up' as const };

	it('hides the project from a non-member (NOT_FOUND)', async () => {
		getMembership.mockResolvedValue(undefined);

		await expect(owner.reorderProjectWorker(reorder)).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(moveProjectWorkerOrder).not.toHaveBeenCalled();
	});

	it('forbids a contributor from reordering', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));

		await expect(owner.reorderProjectWorker(reorder)).rejects.toThrowError(
			expect.objectContaining({ code: 'FORBIDDEN' }),
		);
		expect(moveProjectWorkerOrder).not.toHaveBeenCalled();
	});

	it('lets a projectAdmin move a worker and returns the new order', async () => {
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		moveProjectWorkerOrder.mockResolvedValue([WORKER_ID, 'w2']);

		const result = await owner.reorderProjectWorker({ ...reorder, direction: 'down' });

		expect(moveProjectWorkerOrder).toHaveBeenCalledWith({
			projectId: 'p1',
			workerId: WORKER_ID,
			direction: 'down',
		});
		expect(result).toEqual({ projectId: 'p1', workerIds: [WORKER_ID, 'w2'] });
	});

	it('is NOT_FOUND when the worker holds no enrollment in that project', async () => {
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		moveProjectWorkerOrder.mockResolvedValue(undefined);

		await expect(owner.reorderProjectWorker(reorder)).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
	});

	it('rejects a direction outside the vocabulary before any authorization read', async () => {
		await expect(
			// biome-ignore lint/suspicious/noExplicitAny: exercising the input schema itself.
			owner.reorderProjectWorker({ ...reorder, direction: 'top' as any }),
		).rejects.toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
		expect(getMembership).not.toHaveBeenCalled();
	});
});

describe('workers.enroll (owner offers a worker to a project)', () => {
	it('is NOT_FOUND when the caller does not own the worker', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(enrollWorker).not.toHaveBeenCalled();
		expect(getMembership).not.toHaveBeenCalled();
	});

	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(enrollWorker).not.toHaveBeenCalled();
	});

	it('hides an unknown/inaccessible project as NOT_FOUND (no enrollment written)', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(undefined);

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(enrollWorker).not.toHaveBeenCalled();
	});

	it('enrolls when the caller owns the worker and can see the project', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ worker: makeWorker(), projectId: 'p1', allowedClis: ['claude'] }),
		);
	});

	it('translates a duplicate enrollment (23505) to CONFLICT', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
	});

	it('translates an out-of-capability CLI set to BAD_REQUEST', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockRejectedValue(new AllowedClisNotCapableError(WORKER_ID, ['antigravity']));

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['antigravity'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
	});

	// Issues #690/#946: the project declares the machine's checkout nowhere. A rejection
	// the caller can act on, so `BAD_REQUEST` with the service's own message — which
	// already names the checkout and every repository the project owns — rather than an
	// unexpected failure.
	it('translates a repository mismatch to BAD_REQUEST naming both sides', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockRejectedValue(
			new EnrollmentRepositoryMismatchError(WORKER_ID, 'acme/frontend', ['acme/backend']),
		);

		await expect(
			owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] }),
		).rejects.toThrowError(
			expect.objectContaining({
				code: 'BAD_REQUEST',
				message: expect.stringContaining('acme/frontend'),
			}),
		);
	});

	// Issue #542: `planning` is an ordinary phase — the router neither special-cases
	// it nor consults who owns the machine, whatever the caller's installation role.
	it('enrolls with planning for an ordinary (non-admin) owner', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({
			workerId: WORKER_ID,
			projectId: 'p1',
			allowedClis: ['claude'],
			allowedPhases: ['planning'],
		});

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ allowedPhases: ['planning'] }),
		);
	});

	it('an instanceAdmin may enroll any worker', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await admin.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });
		// instanceAdmin bypasses both the ownership check and assertProjectAccess.
		expect(getMembership).not.toHaveBeenCalled();
		expect(enrollWorker).toHaveBeenCalled();
	});
});

// Issue #784: both approvals routability needs are the same person's when the
// enroller owns the machine *and* administers the project, so the enrollment is
// created already granted. The rule is joint standing, never elevated privilege.
describe('workers.enroll self-administered fast path (issue #784)', () => {
	it('creates an active, consenting enrollment for an owner who is also a projectAdmin', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		enrollWorker.mockResolvedValue(makeEnrollment({ status: 'active', sharingConsent: true }));

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'active', sharingConsent: true }),
		);
	});

	it('leaves a contributor owner on the pending, unconsented path', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'pending', sharingConsent: false }),
		);
	});

	// `member` is below `projectAdmin`, so it pins the threshold rather than
	// merely re-testing the branch the contributor case already covers.
	it('leaves a member owner on the pending, unconsented path', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('member'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'pending', sharingConsent: false }),
		);
	});

	// The case the acceptance criteria rule out: `mayAccessProject` alone would say
	// yes here (an instanceAdmin always may), so the uncalled `getMembership` is what
	// pins the ownership conjunct short-circuiting ahead of it.
	it('does not fast-path an instanceAdmin enrolling someone else’s worker', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await admin.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'pending', sharingConsent: false }),
		);
		expect(getMembership).not.toHaveBeenCalled();
	});

	it('fast-paths an instanceAdmin enrolling their own worker', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));
		enrollWorker.mockResolvedValue(makeEnrollment({ status: 'active', sharingConsent: true }));

		await admin.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'active', sharingConsent: true }),
		);
	});
});

describe('workers concurrency inputs (issue #480)', () => {
	it('rejects a null allocation on enroll — there is no "clear it" value', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));

		await expect(
			owner.enroll({
				workerId: WORKER_ID,
				projectId: 'p1',
				allowedClis: ['claude'],
				// @ts-expect-error the input no longer accepts null — asserted at runtime too
				concurrencyAllocation: null,
			}),
		).rejects.toThrow();
		expect(enrollWorker).not.toHaveBeenCalled();
	});

	it('omits the allocation on enroll so the service applies its default', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ concurrencyAllocation: undefined }),
		);
	});

	it('rejects a null allocation on updateConstraints, leaving the stored value alone', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.updateConstraints({
				enrollmentId: ENROLLMENT_ID,
				// @ts-expect-error the input no longer accepts null — asserted at runtime too
				concurrencyAllocation: null,
			}),
		).rejects.toThrow();
		expect(updateEnrollmentConstraints).not.toHaveBeenCalled();
	});

	it('passes a positive allocation through on updateConstraints', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());
		updateEnrollmentConstraints.mockResolvedValue(makeEnrollment({ concurrencyAllocation: 3 }));

		const result = await owner.updateConstraints({
			enrollmentId: ENROLLMENT_ID,
			concurrencyAllocation: 3,
		});

		expect(result.concurrencyAllocation).toBe(3);
		expect(updateEnrollmentConstraints).toHaveBeenCalledWith(
			expect.objectContaining({ enrollmentId: ENROLLMENT_ID, concurrencyAllocation: 3 }),
		);
	});
});

describe('workers allowed-phase inputs (issue #509)', () => {
	it('passes a phase selection through on updateConstraints', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());
		updateEnrollmentConstraints.mockResolvedValue(
			makeEnrollment({ allowedPhases: ['implementation', 'review'] }),
		);

		const result = await owner.updateConstraints({
			enrollmentId: ENROLLMENT_ID,
			allowedPhases: ['implementation', 'review'],
		});

		expect(result.allowedPhases).toEqual(['implementation', 'review']);
		expect(updateEnrollmentConstraints).toHaveBeenCalledWith(
			expect.objectContaining({
				enrollmentId: ENROLLMENT_ID,
				allowedPhases: ['implementation', 'review'],
			}),
		);
	});

	it('rejects an empty phase selection before it reaches the service', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.updateConstraints({ enrollmentId: ENROLLMENT_ID, allowedPhases: [] }),
		).rejects.toThrow();
		expect(updateEnrollmentConstraints).not.toHaveBeenCalled();
	});

	it('rejects a phase outside the pipeline vocabulary', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.updateConstraints({
				enrollmentId: ENROLLMENT_ID,
				// @ts-expect-error only the pipeline phases are accepted — asserted at runtime too
				allowedPhases: ['deploy'],
			}),
		).rejects.toThrow();
		expect(updateEnrollmentConstraints).not.toHaveBeenCalled();
	});

	it('hides another owner’s enrollment before validating the selection (NOT_FOUND)', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(
			owner.updateConstraints({ enrollmentId: ENROLLMENT_ID, allowedPhases: ['review'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(updateEnrollmentConstraints).not.toHaveBeenCalled();
	});

	// Issue #542: adding `planning` to an ordinary owner's enrollment is an ordinary
	// constraints update — no gate above the enrollment's own phase selection.
	it('adds planning for an ordinary (non-admin) owner', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker());
		updateEnrollmentConstraints.mockResolvedValue(makeEnrollment());

		await owner.updateConstraints({ enrollmentId: ENROLLMENT_ID, allowedPhases: ['planning'] });

		expect(updateEnrollmentConstraints).toHaveBeenCalledWith(
			expect.objectContaining({ allowedPhases: ['planning'] }),
		);
	});

	it('omits the selection on enroll so the service applies its default', async () => {
		getWorker.mockResolvedValue(makeWorker());
		getMembership.mockResolvedValue(membershipFor('contributor'));
		enrollWorker.mockResolvedValue(makeEnrollment());

		await owner.enroll({ workerId: WORKER_ID, projectId: 'p1', allowedClis: ['claude'] });

		expect(enrollWorker).toHaveBeenCalledWith(
			expect.objectContaining({ allowedPhases: undefined }),
		);
	});
});

describe('workers.setConsent (owner controls sharing consent)', () => {
	it('is NOT_FOUND for an unknown enrollment', async () => {
		getEnrollment.mockResolvedValue(undefined);

		await expect(
			owner.setConsent({ enrollmentId: ENROLLMENT_ID, sharingConsent: false }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(setSharingConsent).not.toHaveBeenCalled();
	});

	it('hides an enrollment whose worker the caller does not own (NOT_FOUND)', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(
			owner.setConsent({ enrollmentId: ENROLLMENT_ID, sharingConsent: false }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(setSharingConsent).not.toHaveBeenCalled();
	});

	it('hides the enrollment from an instanceAdmin who does not own the worker either — no override', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getEnrollment.mockResolvedValue(makeEnrollment());
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		await expect(
			admin.setConsent({ enrollmentId: ENROLLMENT_ID, sharingConsent: false }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(setSharingConsent).not.toHaveBeenCalled();
	});

	it('lets the owner revoke sharing consent', async () => {
		getEnrollment.mockResolvedValue(makeEnrollment({ sharingConsent: true }));
		getWorker.mockResolvedValue(makeWorker());
		setSharingConsent.mockResolvedValue(makeEnrollment({ sharingConsent: false }));

		const result = await owner.setConsent({ enrollmentId: ENROLLMENT_ID, sharingConsent: false });
		expect(result.sharingConsent).toBe(false);
		expect(setSharingConsent).toHaveBeenCalledWith(ENROLLMENT_ID, false);
	});
});

// Issue #919. Taking your own machine out of the dispatch pool so you can restart
// it is the machine operator's call, so the procedure is strictly owner-only and
// answers with the machine's server-derived run state — which is what makes it the
// "is it safe to restart yet?" check as well as the write.
describe('workers.setDraining (owner-only, no instanceAdmin override, issue #919)', () => {
	const DRAINED_AT = new Date('2026-09-13T10:00:00Z');

	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(owner.setDraining({ workerId: WORKER_ID, draining: true })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(setWorkerDraining).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(owner.setDraining({ workerId: WORKER_ID, draining: true })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(setWorkerDraining).not.toHaveBeenCalled();
	});

	it('hides another owner’s worker from an instanceAdmin too', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		await expect(admin.setDraining({ workerId: WORKER_ID, draining: true })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(setWorkerDraining).not.toHaveBeenCalled();
	});

	it('returns the drain instant beside the derived busy state', async () => {
		getWorker.mockResolvedValue(makeWorker());
		setWorkerDraining.mockResolvedValue(makeWorker({ drainingSince: DRAINED_AT }));
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-7' });

		const result = await owner.setDraining({ workerId: WORKER_ID, draining: true });

		expect(setWorkerDraining).toHaveBeenCalledWith(WORKER_ID, true);
		expect(result).toMatchObject({
			workerId: WORKER_ID,
			drainingSince: DRAINED_AT.toISOString(),
			busy: true,
			currentRunId: 'run-7',
		});
	});

	// Being busy is the normal reason to drain, so — unlike `remove` — this is never
	// refused for it. The run state is reported, not enforced.
	it('drains a machine that is mid-run rather than refusing', async () => {
		getWorker.mockResolvedValue(makeWorker());
		setWorkerDraining.mockResolvedValue(makeWorker({ drainingSince: DRAINED_AT }));
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-7' });

		await expect(owner.setDraining({ workerId: WORKER_ID, draining: true })).resolves.toMatchObject(
			{ busy: true },
		);
	});

	// The idempotence the repository's `coalesce` provides, asserted at the seam an
	// operator polls through: re-running the command must not restart the clock.
	it('keeps the first instant when the machine is drained twice', async () => {
		getWorker.mockResolvedValue(makeWorker());
		setWorkerDraining.mockResolvedValue(makeWorker({ drainingSince: DRAINED_AT }));

		const first = await owner.setDraining({ workerId: WORKER_ID, draining: true });
		const second = await owner.setDraining({ workerId: WORKER_ID, draining: true });

		expect(second.drainingSince).toBe(first.drainingSince);
	});

	it('clears the flag when draining is false', async () => {
		getWorker.mockResolvedValue(makeWorker());
		setWorkerDraining.mockResolvedValue(makeWorker({ drainingSince: null }));

		const result = await owner.setDraining({ workerId: WORKER_ID, draining: false });

		expect(setWorkerDraining).toHaveBeenCalledWith(WORKER_ID, false);
		expect(result.drainingSince).toBeNull();
	});

	it('is NOT_FOUND when the worker disappears between the check and the write', async () => {
		getWorker.mockResolvedValue(makeWorker());
		setWorkerDraining.mockResolvedValue(undefined);

		await expect(owner.setDraining({ workerId: WORKER_ID, draining: true })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
	});
});

// Issue #1350 — an operator-set cool-down: the machine owner's or an
// instanceAdmin's call, extend-only, and bounded by the observed-reset ceiling.
describe('workers.previewCliRateLimit / setCliRateLimit (owner or instanceAdmin, issue #1350)', () => {
	const NOW = new Date('2026-11-06T12:00:00.000Z');
	const IN_TWO_HOURS = '2026-11-06T14:00:00.000Z';
	const IN_FIVE_HOURS = '2026-11-06T17:00:00.000Z';
	const SECOND_WORKER_ID = '22222222-2222-4222-8222-222222222222';
	const base = { workerId: WORKER_ID, cli: 'claude' as const, until: IN_TWO_HOURS };

	function liveLimit(workerId: string, expiresAt: string, cli = 'claude') {
		return { workerId, cli, expiresAt: new Date(expiresAt), observedAt: NOW, resetHint: null };
	}

	beforeEach(() => {
		vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
		listActiveCliRateLimitsForWorkers.mockResolvedValue(new Map());
		extendWorkerCliRateLimits.mockImplementation(async ({ workerIds }) => workerIds);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		['an unknown worker', undefined],
		['a worker owned by someone else', makeWorker({ ownerUserId: OTHER_ID })],
	])('is NOT_FOUND for %s, writing nothing', async (_label, worker) => {
		getWorker.mockResolvedValue(worker);

		await expect(owner.setCliRateLimit(base)).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		await expect(owner.previewCliRateLimit(base)).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(extendWorkerCliRateLimits).not.toHaveBeenCalled();
		expect(listActiveCliRateLimitsForWorkers).not.toHaveBeenCalled();
	});

	it("lets an instanceAdmin block another owner's machine", async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		const result = await admin.setCliRateLimit(base);

		expect(result.workers).toEqual([
			{
				workerId: WORKER_ID,
				displayName: 'ada-laptop',
				currentExpiresAt: null,
				newExpiresAt: IN_TWO_HOURS,
				change: 'create',
			},
		]);
		expect(extendWorkerCliRateLimits).toHaveBeenCalledWith({
			workerIds: [WORKER_ID],
			cli: 'claude',
			expiresAt: new Date(IN_TWO_HOURS),
			observedAt: NOW,
			resetHint: null,
		});
	});

	it('previews current vs new expiry per machine without writing', async () => {
		getWorker.mockResolvedValue(makeWorker());
		listActiveCliRateLimitsForWorkers.mockResolvedValue(
			new Map([[WORKER_ID, [liveLimit(WORKER_ID, '2026-11-06T13:00:00.000Z')]]]),
		);

		const preview = await owner.previewCliRateLimit({ ...base, resetHint: 'weekly limit' });

		expect(preview).toEqual({
			cli: 'claude',
			scope: 'worker',
			requestedExpiresAt: IN_TWO_HOURS,
			resetHint: 'weekly limit',
			workers: [
				{
					workerId: WORKER_ID,
					displayName: 'ada-laptop',
					currentExpiresAt: '2026-11-06T13:00:00.000Z',
					newExpiresAt: IN_TWO_HOURS,
					change: 'extend',
				},
			],
		});
		expect(listActiveCliRateLimitsForWorkers).toHaveBeenCalledWith([WORKER_ID], NOW);
		expect(extendWorkerCliRateLimits).not.toHaveBeenCalled();
	});

	// Extend only: a later cool-down — on the CLI asked about, not another one — is
	// kept, and the write's own answer decides what the result reports.
	it('never shortens a later cool-down and reports it unchanged', async () => {
		getWorker.mockResolvedValue(makeWorker());
		listActiveCliRateLimitsForWorkers.mockResolvedValue(
			new Map([
				[
					WORKER_ID,
					[liveLimit(WORKER_ID, IN_FIVE_HOURS), liveLimit(WORKER_ID, NOW.toISOString(), 'codex')],
				],
			]),
		);
		extendWorkerCliRateLimits.mockResolvedValue([]);

		const preview = await owner.previewCliRateLimit(base);
		const result = await owner.setCliRateLimit(base);

		for (const answer of [preview, result]) {
			expect(answer.workers).toEqual([
				expect.objectContaining({
					currentExpiresAt: IN_FIVE_HOURS,
					newExpiresAt: IN_FIVE_HOURS,
					change: 'unchanged',
				}),
			]);
		}
	});

	it("blocks every machine the worker's owner operates with scope 'owner'", async () => {
		getWorker.mockResolvedValue(makeWorker());
		listWorkersForOwner.mockResolvedValue([
			makeWorker(),
			makeWorker({ id: SECOND_WORKER_ID, displayName: 'ada-mini' }),
		]);
		listActiveCliRateLimitsForWorkers.mockResolvedValue(
			new Map([[SECOND_WORKER_ID, [liveLimit(SECOND_WORKER_ID, IN_FIVE_HOURS)]]]),
		);
		extendWorkerCliRateLimits.mockResolvedValue([WORKER_ID]);

		const result = await owner.setCliRateLimit({
			...base,
			scope: 'owner',
			durationMinutes: 120,
			until: undefined,
		});

		expect(listWorkersForOwner).toHaveBeenCalledWith(OWNER_ID);
		expect(extendWorkerCliRateLimits).toHaveBeenCalledWith(
			expect.objectContaining({ workerIds: [WORKER_ID, SECOND_WORKER_ID] }),
		);
		expect(result.workers.map((line) => [line.workerId, line.change, line.newExpiresAt])).toEqual([
			[WORKER_ID, 'create', IN_TWO_HOURS],
			[SECOND_WORKER_ID, 'unchanged', IN_FIVE_HOURS],
		]);
	});

	it.each([
		['neither `until` nor `durationMinutes`', { until: undefined }, /exactly one/],
		['both `until` and `durationMinutes`', { durationMinutes: 60 }, /exactly one/],
		['an expiry in the past', { until: '2026-11-06T11:00:00.000Z' }, /in the future/],
		[
			'an expiry past the eight-day ceiling',
			{ until: '2026-11-14T12:00:01.000Z' },
			/at most 8 days/,
		],
	])('refuses %s with BAD_REQUEST, writing nothing', async (_label, overrides, message) => {
		getWorker.mockResolvedValue(makeWorker());

		await expect(owner.setCliRateLimit({ ...base, ...overrides })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST', message: expect.stringMatching(message) }),
		);
		expect(extendWorkerCliRateLimits).not.toHaveBeenCalled();
	});

	it('accepts an expiry exactly at the ceiling', async () => {
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.setCliRateLimit({ ...base, until: '2026-11-14T12:00:00.000Z' }),
		).resolves.toMatchObject({ requestedExpiresAt: '2026-11-14T12:00:00.000Z' });
	});
});

// Issue #933. The one mutation in this tree whose effect is to run *different
// code* on somebody's hardware, so it is strictly owner-only and refuses unless
// the machine is already out of the dispatch pool.
describe('workers.requestUpdate (owner-only, draining-only, issue #933)', () => {
	const DRAINED_AT = new Date('2026-09-13T10:00:00Z');
	const REQUESTED_AT = new Date('2026-09-13T10:05:00Z');

	/** A worker that is drained and so may be asked to update. */
	function drained(overrides: Partial<Worker> = {}): Worker {
		return makeWorker({ drainingSince: DRAINED_AT, ...overrides });
	}

	function requested(target: string): Worker {
		return drained({
			update: {
				requestId: '66666666-6666-4666-8666-666666666666',
				target,
				requestedAt: REQUESTED_AT,
				requestedByUserId: REQUESTER_ID,
				status: null,
				message: null,
				reportedAt: null,
			},
		});
	}

	/** The write accepted the request — its `draining_since` predicate matched. */
	function accepted(target: string) {
		// The three writes `requestWorkerUpdate` now makes in one transaction: the row,
		// the run that records the update (issue #971), and the dispatch that delivers
		// it (issue #972).
		return {
			outcome: 'requested',
			worker: requested(target),
			runId: 'run-1',
			dispatch: { id: 'dispatch-1', wakeSeq: 0, availableAt: new Date(0) },
		};
	}

	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorkerUpdate).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(drained({ ownerUserId: OTHER_ID }));

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorkerUpdate).not.toHaveBeenCalled();
	});

	// Replacing the code a machine runs is the machine operator's call, so it admits
	// no layer-1 override — exactly like `setDraining`, unlike `enroll`.
	it('hides another owner’s worker from an instanceAdmin too', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(drained({ ownerUserId: OWNER_ID }));

		await expect(admin.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorkerUpdate).not.toHaveBeenCalled();
	});

	// The precondition that makes the rest safe: the daemon waits for its in-flight
	// phases to finish, and only draining stops new work arriving into that wait. It is
	// the *write* that tests it (issue #942 review, F1), so the refusal here is worded
	// from the write's own `in-pool` outcome rather than from a read this handler makes
	// first — which is what stops a concurrent `undrain` slipping between the two.
	it('refuses a machine still in the dispatch pool, naming the remedy', async () => {
		const stillInPool = makeWorker({ drainingSince: null });
		getWorker.mockResolvedValue(stillInPool);
		requestWorkerUpdate.mockResolvedValue({ outcome: 'in-pool', worker: stillInPool });

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining(`swarm workers drain ${WORKER_ID}`),
			}),
		);
		expect(publishWorkerUpdateWakeUp).not.toHaveBeenCalled();
	});

	// The same refusal for a machine that *was* draining when this handler read it and
	// was undrained before the write landed — the race the atomic predicate closes.
	it('refuses a machine undrained between the read and the write', async () => {
		getWorker.mockResolvedValue(drained());
		requestWorkerUpdate.mockResolvedValue({
			outcome: 'in-pool',
			worker: makeWorker({ drainingSince: null }),
		});

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining(`swarm workers drain ${WORKER_ID}`),
			}),
		);
		expect(publishWorkerUpdateWakeUp).not.toHaveBeenCalled();
	});

	// Issue #997, phase 2/2 — the third precondition of the mechanism: the daemon
	// applies an update by exiting, so a machine whose own handshake declared that
	// nothing will start it again is refused rather than asked and lost. Worded from
	// the write's own outcome, like the two above, so the row is never asked twice.
	it('refuses a machine that declared it is unsupervised, naming it and the remedy', async () => {
		const unsupervised = drained({ supervision: 'unsupervised' });
		getWorker.mockResolvedValue(unsupervised);
		requestWorkerUpdate.mockResolvedValue({ outcome: 'unsupervised', worker: unsupervised });

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining(unsupervised.displayName),
			}),
		);
		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				message: expect.stringContaining('swarm-worker-agent install'),
			}),
		);
		expect(publishWorkerUpdateWakeUp).not.toHaveBeenCalled();
	});

	// `unknown` is never refused, anywhere: it is what a machine that has never
	// connected, a daemon predating the declaration, and a platform the reads cannot
	// answer for all say, so refusing on it would let a fact SWARM could not establish
	// block an operator who knows better.
	it('does not refuse a machine whose supervision is unknown', async () => {
		getWorker.mockResolvedValue(drained({ supervision: 'unknown' }));
		requestWorkerUpdate.mockResolvedValue(accepted('main'));

		await expect(
			owner.requestUpdate({ workerId: WORKER_ID, target: 'main' }),
		).resolves.toMatchObject({ workerId: WORKER_ID, target: 'main' });
	});

	it('records the request and publishes it for the router to push', async () => {
		getWorker.mockResolvedValue(drained());
		requestWorkerUpdate.mockResolvedValue(accepted('main'));

		const result = await owner.requestUpdate({ workerId: WORKER_ID, target: 'main' });

		// Issue #922 — the fourth argument is who asked, which for this owner-scoped form
		// is always the caller themselves.
		expect(requestWorkerUpdate).toHaveBeenCalledWith(
			WORKER_ID,
			expect.any(String),
			'main',
			OWNER_ID,
		);
		expect(publishWorkerUpdateWakeUp).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'dispatch-1' }),
		);
		expect(result).toMatchObject({
			workerId: WORKER_ID,
			target: 'main',
			requestedAt: REQUESTED_AT.toISOString(),
			drainingSince: DRAINED_AT.toISOString(),
		});
	});

	// The id the row waits on is the id the push carries, so the report can only ever
	// close the request it actually answers.
	it('mints the request id server-side and answers with it', async () => {
		getWorker.mockResolvedValue(drained());
		requestWorkerUpdate.mockResolvedValue(accepted('main'));

		const result = await owner.requestUpdate({ workerId: WORKER_ID, target: 'main' });

		expect(result.requestId).toBe(requestWorkerUpdate.mock.calls[0]?.[1]);
	});

	// Rejected at the API rather than minutes later by a machine that had to be woken
	// to say so — and the grammar is the security boundary, not a nicety.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
		['a revision expression', 'main~2'],
	])('rejects %s as a target with BAD_REQUEST', async (_what, target) => {
		getWorker.mockResolvedValue(drained());

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(requestWorkerUpdate).not.toHaveBeenCalled();
	});

	it('is NOT_FOUND when the worker disappears between the check and the write', async () => {
		getWorker.mockResolvedValue(drained());
		requestWorkerUpdate.mockResolvedValue({ outcome: 'not-found' });

		await expect(owner.requestUpdate({ workerId: WORKER_ID, target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(publishWorkerUpdateWakeUp).not.toHaveBeenCalled();
	});

	// Re-issuing overwrites, which is the only form of re-targeting this phase has.
	it('overwrites an unanswered request with a fresh id', async () => {
		getWorker.mockResolvedValue(drained());
		requestWorkerUpdate.mockResolvedValueOnce(accepted('main'));
		const first = await owner.requestUpdate({ workerId: WORKER_ID, target: 'main' });
		requestWorkerUpdate.mockResolvedValueOnce(accepted('v2'));
		const second = await owner.requestUpdate({ workerId: WORKER_ID, target: 'v2' });

		expect(second.requestId).not.toBe(first.requestId);
		expect(requestWorkerUpdate).toHaveBeenLastCalledWith(
			WORKER_ID,
			second.requestId,
			'v2',
			OWNER_ID,
		);
	});
});

// Issue #955. The per-machine worktree sweep: the same owner-only rule as the update
// request, and deliberately none of its draining precondition.
describe('workers.requestWorktreeSweep (owner-only, no drain, issue #955)', () => {
	const SECOND_WORKER_ID = '22222222-2222-4222-8222-222222222222';
	const REQUESTED_AT = new Date('2026-09-14T09:00:00Z');
	const REPORTED_AT = new Date('2026-09-07T09:05:00Z');

	/** The sweep a machine last reported — the record asking again leaves standing. */
	function lastSweep(): Worker['worktreeSweep'] {
		return {
			requestId: null,
			requestedAt: new Date('2026-09-07T09:00:00Z'),
			status: 'swept',
			reportedAt: REPORTED_AT,
			result: {
				removed: [
					{
						projectId: 'swarm',
						taskId: '900',
						path: '/home/ada/swarm/.swarm-workspaces/task-900',
						lastTouchedAt: '2026-08-20T09:00:00.000Z',
						ageDays: 18,
						hadUncommittedChanges: true,
						hadUnpushedCommits: false,
					},
				],
				removedCount: 1,
				keptLiveCount: 0,
				failedCount: 0,
				message: 'Swept 1 project(s): removed 1 abandoned checkout(s), kept 0 still in use.',
			},
		};
	}

	/**
	 * The row after the write: the request pending, and whatever outcome the machine
	 * had already reported still standing — the write replaces the request pair only
	 * (issue #956).
	 */
	function requested(previous: Worker['worktreeSweep'] = null): Worker {
		return makeWorker({
			worktreeSweep: {
				requestId: '77777777-7777-4777-8777-777777777777',
				requestedAt: REQUESTED_AT,
				status: previous?.status ?? null,
				reportedAt: previous?.reportedAt ?? null,
				result: previous?.result ?? null,
			},
		});
	}

	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(owner.requestWorktreeSweep({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorktreeSweep).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(owner.requestWorktreeSweep({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorktreeSweep).not.toHaveBeenCalled();
	});

	// Strictly the machine owner's, exactly like `requestUpdate`: an administrator
	// gets the same NOT_FOUND a stranger does.
	it('admits no instanceAdmin override', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker());

		await expect(admin.requestWorktreeSweep({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(requestWorktreeSweep).not.toHaveBeenCalled();
	});

	// The deviation from `requestUpdate` that matters: a sweep disturbs no in-flight
	// run, so a machine in the pool is asked rather than refused.
	it('asks a machine that is still in the dispatch pool', async () => {
		getWorker.mockResolvedValue(makeWorker({ drainingSince: null }));
		requestWorktreeSweep.mockResolvedValue(requested());

		const result = await owner.requestWorktreeSweep({ workerId: WORKER_ID });

		expect(requestWorktreeSweep).toHaveBeenCalledWith(WORKER_ID, expect.any(String));
		expect(publishWorktreeSweepRequest).toHaveBeenCalledWith(WORKER_ID);
		expect(result).toMatchObject({
			workerId: WORKER_ID,
			requestedAt: REQUESTED_AT.toISOString(),
		});
	});

	// The id the row waits on is the id the push carries, so the report can only ever
	// close the request it actually answers.
	it('mints the request id server-side and answers with it', async () => {
		getWorker.mockResolvedValue(makeWorker());
		requestWorktreeSweep.mockResolvedValue(requested());

		const result = await owner.requestWorktreeSweep({ workerId: WORKER_ID });

		expect(result.requestId).toBe(requestWorktreeSweep.mock.calls[0]?.[1]);
	});

	// The answer carries the record as it stood when the question was asked, so one
	// command both asks and reports.
	it('answers with the sweep on record when the request was made', async () => {
		getWorker.mockResolvedValue(makeWorker({ worktreeSweep: lastSweep() }));
		requestWorktreeSweep.mockResolvedValue(requested());

		const result = await owner.requestWorktreeSweep({ workerId: WORKER_ID });

		expect(result.previousSweep).toMatchObject({
			reportedAt: REPORTED_AT.toISOString(),
			status: 'swept',
			result: { removedCount: 1 },
		});
	});

	it('answers with no previous sweep for a machine that has never been asked', async () => {
		getWorker.mockResolvedValue(makeWorker());
		requestWorktreeSweep.mockResolvedValue(requested());

		const result = await owner.requestWorktreeSweep({ workerId: WORKER_ID });

		expect(result.previousSweep).toBeNull();
	});

	it('is NOT_FOUND when the worker disappears between the check and the write', async () => {
		getWorker.mockResolvedValue(makeWorker());
		requestWorktreeSweep.mockResolvedValue(undefined);

		await expect(owner.requestWorktreeSweep({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(publishWorktreeSweepRequest).not.toHaveBeenCalled();
	});

	// Issue #956. The read half: every machine's last recorded sweep, asking for
	// nothing and replacing nothing — which is what the mutation above cannot do.
	describe('workers.listSweeps (installation-wide read, issue #956)', () => {
		it('is FORBIDDEN for a non-administrator, and never narrowed to their own machines', async () => {
			await expect(owner.listSweeps()).rejects.toThrowError(
				expect.objectContaining({ code: 'FORBIDDEN' }),
			);
			expect(listAllWorkers).not.toHaveBeenCalled();
		});

		it('reports every machine on the installation with its last sweep', async () => {
			const admin = workersRouter.createCaller({ user: ADMIN_USER });
			listAllWorkers.mockResolvedValue([
				makeWorker({ worktreeSweep: lastSweep() }),
				makeWorker({ id: SECOND_WORKER_ID, displayName: 'ada-desktop', ownerUserId: OTHER_ID }),
			]);

			const result = await admin.listSweeps();

			expect(result.workers).toMatchObject([
				{
					workerId: WORKER_ID,
					displayName: 'ada-laptop',
					pendingRequestedAt: null,
					lastSweep: {
						reportedAt: REPORTED_AT.toISOString(),
						status: 'swept',
						result: { removedCount: 1 },
					},
				},
				// A machine nobody has ever asked — "never swept" for the reader.
				{ workerId: SECOND_WORKER_ID, pendingRequestedAt: null, lastSweep: null },
			]);
		});

		// The ordinary state of a machine offline since the weekly signal went out:
		// asked, not yet heard from, and handed the request on its next connection.
		it('names an outstanding request nobody has answered yet', async () => {
			const admin = workersRouter.createCaller({ user: ADMIN_USER });
			listAllWorkers.mockResolvedValue([requested()]);

			const result = await admin.listSweeps();

			expect(result.workers[0]).toMatchObject({
				pendingRequestedAt: REQUESTED_AT.toISOString(),
				lastSweep: null,
			});
		});

		// The readout's whole reason for existing (issue #956): the unattended weekly
		// ask must not turn a machine that swept last week into one that has "never
		// swept" merely because it was asleep when this week's signal went out. Both
		// facts are reported — what it last removed, and that it owes an answer.
		it('keeps the last reported sweep beside an outstanding request', async () => {
			const admin = workersRouter.createCaller({ user: ADMIN_USER });
			listAllWorkers.mockResolvedValue([requested(lastSweep())]);

			const result = await admin.listSweeps();

			expect(result.workers[0]).toMatchObject({
				pendingRequestedAt: REQUESTED_AT.toISOString(),
				lastSweep: {
					reportedAt: REPORTED_AT.toISOString(),
					status: 'swept',
					result: { removedCount: 1 },
				},
			});
		});
	});
});

// Issue #921. The fleet form of the same request: one action over every machine the
// caller owns, refusing none of them for its state. The disposition table itself is
// `tests/unit/api/worker-update-fanout.test.ts`; what this suite pins is the scope
// the selection runs under and the shape it answers in.
describe('workers.requestUpdateForMine (owner-scoped fan-out, issue #921)', () => {
	const REQUESTED_AT = new Date('2026-09-13T10:05:00Z');
	const REPORTED_AT = new Date('2026-09-13T10:09:00Z');

	function entry(overrides: Record<string, unknown> = {}) {
		return {
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			disposition: 'requested',
			update: {
				requestId: '66666666-6666-4666-8666-666666666666',
				target: 'main',
				requestedAt: REQUESTED_AT,
				requestedByUserId: REQUESTER_ID,
				status: null,
				message: null,
				reportedAt: null,
			},
			...overrides,
		};
	}

	it('fans out over the caller’s own machines and nothing wider', async () => {
		const workers = [makeWorker()];
		listWorkersForOwner.mockResolvedValue(workers);
		fanOutWorkerUpdate.mockResolvedValue([entry()]);

		const result = await owner.requestUpdateForMine({ target: 'main' });

		expect(listWorkersForOwner).toHaveBeenCalledExactlyOnceWith(OWNER_ID);
		expect(fanOutWorkerUpdate).toHaveBeenCalledWith(workers, 'main', OWNER_ID);
		expect(result.target).toBe('main');
		expect(result.workers).toHaveLength(1);
		// The installation roster is never read — this is owner self-service.
		expect(listDashboardWorkers).not.toHaveBeenCalled();
	});

	// Issue #922 is answered by `requestUpdateForInstallation`, not by this one: an
	// installation administrator calling *this* gets their own machines, like anybody
	// else, so the two selections stay separate rules rather than one that widens.
	it('gives an instanceAdmin their own machines and nobody else’s', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		listWorkersForOwner.mockResolvedValue([]);
		fanOutWorkerUpdate.mockResolvedValue([]);

		await admin.requestUpdateForMine({ target: 'main' });

		expect(listWorkersForOwner).toHaveBeenCalledExactlyOnceWith(ADMIN_USER.id);
	});

	// One refusal for the whole call rather than an identical one per machine — and
	// the grammar is the security boundary, so it is checked before anything is read.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
	])('rejects %s as a target with BAD_REQUEST, reading nothing', async (_what, target) => {
		await expect(owner.requestUpdateForMine({ target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(listWorkersForOwner).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	it('answers an owner with no machines honestly, not with an error', async () => {
		listWorkersForOwner.mockResolvedValue([]);
		fanOutWorkerUpdate.mockResolvedValue([]);

		await expect(owner.requestUpdateForMine({ target: 'main' })).resolves.toEqual({
			target: 'main',
			workers: [],
		});
	});

	// The same explicit ISO treatment every other timestamp on this router gets, so a
	// browser reads strings rather than whatever the serializer makes of a `Date`.
	it('serialises the update state’s instants as ISO strings', async () => {
		listWorkersForOwner.mockResolvedValue([makeWorker()]);
		fanOutWorkerUpdate.mockResolvedValue([
			entry({
				disposition: 'answered',
				update: {
					requestId: null,
					target: 'main',
					requestedAt: REQUESTED_AT,
					requestedByUserId: REQUESTER_ID,
					status: 'applied',
					message: 'restarting',
					reportedAt: REPORTED_AT,
				},
			}),
		]);

		const result = await owner.requestUpdateForMine({ target: 'main' });

		expect(result.workers[0]).toMatchObject({
			disposition: 'answered',
			update: {
				status: 'applied',
				requestedAt: REQUESTED_AT.toISOString(),
				reportedAt: REPORTED_AT.toISOString(),
			},
		});
	});

	// A machine that was skipped carries no update state at all, and that has to
	// survive the serializer rather than becoming an empty object.
	it('passes a null update state through as null', async () => {
		listWorkersForOwner.mockResolvedValue([makeWorker({ drainingSince: null })]);
		fanOutWorkerUpdate.mockResolvedValue([entry({ disposition: 'in-pool', update: null })]);

		const result = await owner.requestUpdateForMine({ target: 'main' });

		expect(result.workers[0]).toMatchObject({ disposition: 'in-pool', update: null });
	});
});

describe('workers.requestUpdateForInstallation (installation-wide request, issue #922)', () => {
	const admin = workersRouter.createCaller({ user: ADMIN_USER });
	const OTHER_WORKER_ID = '22222222-2222-4222-8222-222222222222';
	const DRAINED_AT = new Date('2026-09-13T10:00:00Z');

	/** Two machines under two different owners — the case the whole issue is about. */
	function twoOwners(): Worker[] {
		return [
			makeWorker({ drainingSince: DRAINED_AT }),
			makeWorker({
				id: OTHER_WORKER_ID,
				ownerUserId: OTHER_ID,
				displayName: 'root-box',
				drainingSince: DRAINED_AT,
			}),
		];
	}

	function fanoutEntry(overrides: Record<string, unknown> = {}) {
		return {
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			disposition: 'requested',
			update: null,
			...overrides,
		};
	}

	beforeEach(() => {
		listUsers.mockResolvedValue([OWNER_USER, ADMIN_USER]);
	});

	// The answer this issue settled: an administrator may ask machines they do not own.
	it('fans out over every machine on the installation, not the caller’s own', async () => {
		const workers = twoOwners();
		listAllWorkers.mockResolvedValue(workers);
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry(),
			fanoutEntry({ workerId: OTHER_WORKER_ID, displayName: 'root-box' }),
		]);

		const result = await admin.requestUpdateForInstallation({ target: 'main' });

		expect(listAllWorkers).toHaveBeenCalledOnce();
		expect(listWorkersForOwner).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).toHaveBeenCalledWith(
			expect.arrayContaining(workers),
			'main',
			ADMIN_USER.id,
		);
		expect(result.workers.map((worker) => worker.workerId)).toEqual([WORKER_ID, OTHER_WORKER_ID]);
	});

	// Every machine is labelled with the person who would have to act on it — the drain
	// an administrator cannot run.
	it('names each machine’s owner', async () => {
		listAllWorkers.mockResolvedValue(twoOwners());
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry(),
			fanoutEntry({ workerId: OTHER_WORKER_ID, displayName: 'root-box' }),
		]);

		const result = await admin.requestUpdateForInstallation({ target: 'main' });

		expect(result.workers.map((worker) => worker.owner?.identifier)).toEqual([
			OWNER_USER.identifier,
			ADMIN_USER.identifier,
		]);
		expect(result.requestedBy).toBe(ADMIN_USER.identifier);
	});

	// The other half of the authorization decision: asking is an administrator's, but
	// draining is still the owner's — and since issue #975 removed the per-host opt-in,
	// the only switch left to them — so a machine in the pool comes back untouched.
	it('reports a machine its owner has not drained rather than moving it', async () => {
		listAllWorkers.mockResolvedValue([makeWorker()]);
		fanOutWorkerUpdate.mockResolvedValue([fanoutEntry({ disposition: 'in-pool' })]);

		const result = await admin.requestUpdateForInstallation({ target: 'main' });

		expect(result.workers[0]).toMatchObject({ disposition: 'in-pool' });
	});

	// Refused outright, never narrowed: an installation-wide action that quietly became
	// an owner-scoped one would be read as the whole installation.
	it('refuses a non-administrator with FORBIDDEN and reads nothing', async () => {
		await expect(owner.requestUpdateForInstallation({ target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'FORBIDDEN' }),
		);
		expect(listAllWorkers).not.toHaveBeenCalled();
		expect(listWorkersForOwner).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	// The grammar is the security boundary — the value ends up handed to `git` on
	// unattended machines — so it is checked before the roster is read, and once.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
	])('rejects %s as a target with BAD_REQUEST, reading nothing', async (_what, target) => {
		await expect(admin.requestUpdateForInstallation({ target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(listAllWorkers).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	it('answers an installation with no machines honestly, not with an error', async () => {
		fanOutWorkerUpdate.mockResolvedValue([]);

		await expect(admin.requestUpdateForInstallation({ target: 'main' })).resolves.toMatchObject({
			target: 'main',
			workers: [],
		});
	});

	// The same explicit ISO treatment every other timestamp on this router gets.
	it('serialises the update state’s instants as ISO strings', async () => {
		listAllWorkers.mockResolvedValue([makeWorker({ drainingSince: DRAINED_AT })]);
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry({
				update: {
					requestId: '66666666-6666-4666-8666-666666666666',
					target: 'main',
					requestedAt: DRAINED_AT,
					requestedByUserId: ADMIN_USER.id,
					status: null,
					message: null,
					reportedAt: null,
				},
			}),
		]);

		const result = await admin.requestUpdateForInstallation({ target: 'main' });

		expect(result.workers[0]?.update).toMatchObject({
			requestedByUserId: ADMIN_USER.id,
			requestedAt: DRAINED_AT.toISOString(),
			reportedAt: null,
		});
	});
});

/**
 * The third selection over the one fan-out (issue #1010): a project's own machines,
 * asked by that project's administrator. What this suite owns is the authorization,
 * the selection and the wire shape — the fan-out has its own suite
 * (`tests/unit/api/worker-update-fanout.test.ts`).
 */
describe('workers.requestUpdateForProject (project-scoped request, issue #1010)', () => {
	const SECOND_WORKER_ID = '22222222-2222-4222-8222-222222222222';
	const THIRD_WORKER_ID = '33333333-3333-4333-8333-333333333333';
	const DRAINED_AT = new Date('2026-09-15T10:00:00Z');
	/** Somebody else's machine in the same project — the case the labelling is for. */
	const OTHER_USER: SwarmUser = {
		...OWNER_USER,
		id: OTHER_ID,
		identifier: 'grace@example.com',
		displayName: 'Grace',
	};

	/** Two of the project's machines, under two different owners. */
	function enrolled(): Worker[] {
		return [
			makeWorker({ drainingSince: DRAINED_AT }),
			makeWorker({
				id: SECOND_WORKER_ID,
				ownerUserId: OTHER_ID,
				displayName: 'grace-box',
				drainingSince: DRAINED_AT,
			}),
		];
	}

	/** The project's configured order, and the rows the ids in it resolve to. */
	function seedRoster(workers: Worker[]) {
		listProjectWorkerIdsInOrder.mockResolvedValue(workers.map((worker) => worker.id));
		const byId = new Map(workers.map((worker) => [worker.id, worker]));
		getWorker.mockImplementation(async (workerId: string) => byId.get(workerId));
	}

	function fanoutEntry(overrides: Record<string, unknown> = {}) {
		return {
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			disposition: 'requested',
			update: null,
			...overrides,
		};
	}

	beforeEach(() => {
		getMembership.mockResolvedValue(membershipFor('projectAdmin'));
		getUserById.mockImplementation(async (userId: string) =>
			[OWNER_USER, OTHER_USER].find((user) => user.id === userId),
		);
	});

	// The selection, and the two it is deliberately not: the tab renders the project's
	// configured order, so a report in any other one would not line up with the list
	// the operator read it against.
	it('fans out over exactly the project’s machines, in the project’s own order', async () => {
		const [ada, grace] = enrolled();
		seedRoster([grace, ada]);
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry({ workerId: SECOND_WORKER_ID, displayName: 'grace-box' }),
			fanoutEntry(),
		]);

		const result = await owner.requestUpdateForProject({ projectId: 'p1', target: 'main' });

		expect(listProjectWorkerIdsInOrder).toHaveBeenCalledWith('p1');
		expect(fanOutWorkerUpdate).toHaveBeenCalledWith([grace, ada], 'main', OWNER_ID);
		expect(listAllWorkers).not.toHaveBeenCalled();
		expect(listWorkersForOwner).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			projectId: 'p1',
			target: 'main',
			requestedBy: OWNER_USER.identifier,
		});
		expect(result.workers.map((worker) => worker.workerId)).toEqual([SECOND_WORKER_ID, WORKER_ID]);
	});

	// An update moves a machine's install root, so the project's roster reaches machines
	// their owners will have to deal with — each line names whose.
	it('asks a machine owned by someone else and labels it with its owner', async () => {
		const [ada, grace] = enrolled();
		seedRoster([ada, grace]);
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry(),
			fanoutEntry({ workerId: SECOND_WORKER_ID, displayName: 'grace-box' }),
		]);

		const result = await owner.requestUpdateForProject({ projectId: 'p1', target: 'main' });

		expect(result.workers.map((worker) => worker.owner?.identifier)).toEqual([
			OWNER_USER.identifier,
			OTHER_USER.identifier,
		]);
		// One lookup per distinct owner, and never the installation-wide users read: a
		// project administrator is not an `instanceAdmin`.
		expect(listUsers).not.toHaveBeenCalled();
		expect(getUserById).toHaveBeenCalledTimes(2);
	});

	// The same reading the roster and the installation-wide report give it.
	it('reports an owner that no longer resolves as null rather than dropping the machine', async () => {
		seedRoster([makeWorker({ drainingSince: DRAINED_AT })]);
		getUserById.mockResolvedValue(undefined);
		fanOutWorkerUpdate.mockResolvedValue([fanoutEntry()]);

		const result = await owner.requestUpdateForProject({ projectId: 'p1', target: 'main' });

		expect(result.workers).toHaveLength(1);
		expect(result.workers[0]?.owner).toBeNull();
	});

	// Deregistered between the order read and its row read: there is no machine left to
	// say anything about, so it is left out rather than given a disposition.
	it('drops an id the project’s order still names but no worker row answers', async () => {
		const [ada] = enrolled();
		listProjectWorkerIdsInOrder.mockResolvedValue([ada.id, THIRD_WORKER_ID]);
		getWorker.mockImplementation(async (workerId: string) =>
			workerId === ada.id ? ada : undefined,
		);
		fanOutWorkerUpdate.mockResolvedValue([fanoutEntry()]);

		await owner.requestUpdateForProject({ projectId: 'p1', target: 'main' });

		expect(fanOutWorkerUpdate).toHaveBeenCalledWith([ada], 'main', OWNER_ID);
	});

	// One machine's state never refuses the whole call — the fan-out's own rule, which
	// this selection inherits rather than restates.
	it('reports the refusal dispositions rather than throwing on them', async () => {
		seedRoster(enrolled());
		fanOutWorkerUpdate.mockResolvedValue([
			fanoutEntry({ disposition: 'in-pool' }),
			fanoutEntry({
				workerId: SECOND_WORKER_ID,
				displayName: 'grace-box',
				disposition: 'no-project',
			}),
			fanoutEntry({
				workerId: THIRD_WORKER_ID,
				displayName: 'root-box',
				disposition: 'unsupervised',
			}),
		]);

		const result = await owner.requestUpdateForProject({ projectId: 'p1', target: 'main' });

		expect(result.workers.map((worker) => worker.disposition)).toEqual([
			'in-pool',
			'no-project',
			'unsupervised',
		]);
	});

	// The project roster's own rule, the one `approveEnrollment`/`setStatus`/
	// `reorderProjectWorker` already apply.
	it('forbids a contributor and asks no machine', async () => {
		getMembership.mockResolvedValue(membershipFor('contributor'));

		await expect(
			owner.requestUpdateForProject({ projectId: 'p1', target: 'main' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
		expect(listProjectWorkerIdsInOrder).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	it('hides the project from a non-member (NOT_FOUND) and asks no machine', async () => {
		getMembership.mockResolvedValue(undefined);

		await expect(
			owner.requestUpdateForProject({ projectId: 'p1', target: 'main' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(listProjectWorkerIdsInOrder).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	// The grammar is the security boundary — the value ends up handed to `git` on
	// unattended machines — so it is checked before anything is read, and once.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
	])('rejects %s as a target with BAD_REQUEST, reading nothing', async (_what, target) => {
		await expect(owner.requestUpdateForProject({ projectId: 'p1', target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(getMembership).not.toHaveBeenCalled();
		expect(listProjectWorkerIdsInOrder).not.toHaveBeenCalled();
		expect(fanOutWorkerUpdate).not.toHaveBeenCalled();
	});

	it('answers a project with no enrolled machines honestly, not with an error', async () => {
		seedRoster([]);
		fanOutWorkerUpdate.mockResolvedValue([]);

		await expect(
			owner.requestUpdateForProject({ projectId: 'p1', target: 'main' }),
		).resolves.toEqual({
			projectId: 'p1',
			target: 'main',
			requestedBy: OWNER_USER.identifier,
			workers: [],
		});
	});
});

describe('workers.startFleetUpdate / fleetUpdateStatus (staged rollout, issue #940)', () => {
	const ROLLOUT_ID = '99999999-9999-4999-8999-999999999999';
	const SIGNALLED_AT = new Date('2026-09-13T11:05:00Z');
	const SETTLED_AT = new Date('2026-09-13T11:20:00Z');

	function view(overrides: Record<string, unknown> = {}) {
		return {
			rollout: {
				id: ROLLOUT_ID,
				requestedByUserId: OWNER_ID,
				scope: 'owner',
				target: 'main',
				waveSize: 1,
				status: 'in_progress',
				haltReason: null,
				createdAt: new Date('2026-09-13T11:00:00Z'),
				updatedAt: new Date('2026-09-13T11:20:00Z'),
				...overrides,
			},
			members: [
				{
					workerId: WORKER_ID,
					displayName: 'ada-laptop',
					ownerUserId: OWNER_ID,
					position: 0,
					state: 'done',
					requestId: null,
					outcome: 'applied',
					message: 'restarting',
					drainedByRollout: true,
					fencingTokenAtSignal: 7,
					buildCommitAtSignal: 'aaaaaaa',
					signalledAt: SIGNALLED_AT,
					settledAt: SETTLED_AT,
				},
			],
		};
	}

	it('stages the rollout over the caller’s own machines and nothing wider', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await owner.startFleetUpdate({ target: 'main', waveSize: 2 });

		expect(startRollout).toHaveBeenCalledExactlyOnceWith({
			ownerUserId: OWNER_ID,
			scope: 'owner',
			target: 'main',
			waveSize: 2,
		});
		expect(result.action).toBe('started');
		// The installation roster is never read — this is owner self-service.
		expect(listDashboardWorkers).not.toHaveBeenCalled();
	});

	// The guard against this phase answering issue #922 by accident: an installation
	// administrator stages a rollout over their *own* machines, exactly like anybody else.
	it('gives an instanceAdmin their own machines and nobody else’s', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		startRollout.mockResolvedValue({ outcome: 'no-machines' });

		await admin.startFleetUpdate({ target: 'main' });

		expect(startRollout).toHaveBeenCalledWith(
			expect.objectContaining({ ownerUserId: ADMIN_USER.id, scope: 'owner' }),
		);
	});

	// Re-running the command is how a rollout is advanced, so the build it is already
	// moving to must never be refused.
	it('reports an advance rather than an error when one is already under way', async () => {
		startRollout.mockResolvedValue({ outcome: 'advanced', view: view() });

		await expect(owner.startFleetUpdate({ target: 'main' })).resolves.toMatchObject({
			action: 'advanced',
		});
	});

	it('is CONFLICT for a different target mid-move, naming the status command', async () => {
		startRollout.mockResolvedValue({ outcome: 'conflict', view: view() });

		await expect(owner.startFleetUpdate({ target: 'fix/hotfix' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining('swarm workers update --status'),
			}),
		);
	});

	// One refusal for the whole call, before any machine is drained — and the grammar
	// is the security boundary, so it is checked before anything is read.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
	])('rejects %s as a target with BAD_REQUEST, staging nothing', async (_what, target) => {
		await expect(owner.startFleetUpdate({ target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(startRollout).not.toHaveBeenCalled();
	});

	it.each([
		['zero', 0],
		['negative', -1],
		['fractional', 1.5],
	])('rejects a %s wave size with BAD_REQUEST', async (_what, waveSize) => {
		await expect(owner.startFleetUpdate({ target: 'main', waveSize })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(startRollout).not.toHaveBeenCalled();
	});

	it('answers an owner with no machines honestly, not with an error', async () => {
		startRollout.mockResolvedValue({ outcome: 'no-machines' });

		await expect(owner.startFleetUpdate({ target: 'main' })).resolves.toEqual({
			action: 'no-machines',
			target: 'main',
			rollout: null,
		});
	});

	// Issue #1146: nothing to move is a no-op, not a rollout that drains everybody.
	it('answers a fleet already on the target commit with no rollout at all', async () => {
		startRollout.mockResolvedValue({ outcome: 'all-current' });

		await expect(owner.startFleetUpdate({ target: 'eb9b79e' })).resolves.toEqual({
			action: 'all-current',
			target: 'eb9b79e',
			rollout: null,
		});
	});

	// The same explicit ISO treatment every other timestamp on this router gets.
	it('serialises the rollout’s and every member’s instants as ISO strings', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await owner.startFleetUpdate({ target: 'main' });

		expect(result.rollout).toMatchObject({
			createdAt: '2026-09-13T11:00:00.000Z',
			updatedAt: '2026-09-13T11:20:00.000Z',
		});
		expect(result.rollout?.members[0]).toMatchObject({
			displayName: 'ada-laptop',
			state: 'done',
			signalledAt: SIGNALLED_AT.toISOString(),
			settledAt: SETTLED_AT.toISOString(),
		});
	});

	it('reads the caller’s latest rollout without advancing anything', async () => {
		getRolloutForOwner.mockResolvedValue(
			view({
				status: 'halted',
				haltReason: "worker 'ada-laptop' reported failed: npm ci exited 1",
			}),
		);

		const result = await owner.fleetUpdateStatus();

		expect(getRolloutForOwner).toHaveBeenCalledExactlyOnceWith(OWNER_ID);
		expect(startRollout).not.toHaveBeenCalled();
		expect(result.rollout).toMatchObject({ status: 'halted' });
		expect(result.rollout?.haltReason).toContain('npm ci exited 1');
	});

	// The cross-scope refusal seen from the owner's side (issue #1024): an
	// installation-wide rollout already names their machines, so a second rollout over
	// the same set is refused rather than run alongside it.
	it('is CONFLICT while an installation-wide rollout is in progress', async () => {
		startRollout.mockResolvedValue({ outcome: 'blocked-by-other-scope', view: view() });

		await expect(owner.startFleetUpdate({ target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining('workers.fleetUpdateStatusForInstallation'),
			}),
		);
	});

	// Owner-scoped members are always the caller's own machines, so labelling them
	// costs no `listUsers()` read — the caller is the whole truth.
	it('labels the caller’s own members without reading every user', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await owner.startFleetUpdate({ target: 'main' });

		expect(result.rollout?.members[0]?.owner).toMatchObject({
			userId: OWNER_ID,
			identifier: OWNER_USER.identifier,
		});
		expect(listUsers).not.toHaveBeenCalled();
	});
});

/**
 * The installation-wide staged rollout (issue #1024) — the `instanceAdmin` twin of
 * the pair above. What this suite owns is the authorization, the two `CONFLICT`
 * wordings and the owner labelling; the state machine has its own suite
 * (`tests/unit/api/worker-update-rollout.test.ts`).
 */
describe('workers.startFleetUpdateForInstallation / …ForInstallation status (issue #1024)', () => {
	const admin = workersRouter.createCaller({ user: ADMIN_USER });
	const ROLLOUT_ID = '99999999-9999-4999-8999-999999999999';
	const OTHER_WORKER_ID = '22222222-2222-4222-8222-222222222222';
	const GONE_WORKER_ID = '33333333-3333-4333-8333-333333333333';

	/** A rollout over two owners' machines, plus a member whose `workers` row has gone. */
	function view(overrides: Record<string, unknown> = {}) {
		return {
			rollout: {
				id: ROLLOUT_ID,
				requestedByUserId: ADMIN_USER.id,
				scope: 'installation',
				target: 'main',
				waveSize: 1,
				status: 'in_progress',
				haltReason: null,
				createdAt: new Date('2026-09-13T11:00:00Z'),
				updatedAt: new Date('2026-09-13T11:20:00Z'),
				...overrides,
			},
			members: [
				member(WORKER_ID, 'ada-laptop', 0, OWNER_ID),
				member(OTHER_WORKER_ID, 'root-box', 1, ADMIN_USER.id),
				member(GONE_WORKER_ID, GONE_WORKER_ID, 2, null),
			],
		};
	}

	function member(
		workerId: string,
		displayName: string,
		position: number,
		ownerUserId: string | null,
	) {
		return {
			workerId,
			displayName,
			ownerUserId,
			position,
			state: 'queued',
			requestId: null,
			outcome: null,
			message: null,
			drainedByRollout: false,
			fencingTokenAtSignal: null,
			buildCommitAtSignal: null,
			signalledAt: null,
			settledAt: null,
		};
	}

	beforeEach(() => {
		listUsers.mockResolvedValue([OWNER_USER, ADMIN_USER]);
	});

	it('stages the rollout over every machine on the installation', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await admin.startFleetUpdateForInstallation({ target: 'main', waveSize: 2 });

		expect(startRollout).toHaveBeenCalledExactlyOnceWith({
			// Who asked — the membership is the scope's, not this id's.
			ownerUserId: ADMIN_USER.id,
			scope: 'installation',
			target: 'main',
			waveSize: 2,
		});
		expect(result.action).toBe('started');
	});

	// Every member is labelled with the person who owns the machine — the one thing an
	// administrator can do about a machine the rollout could not move is go and ask them.
	it('names each member’s owner, and an unresolvable one as null', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await admin.startFleetUpdateForInstallation({ target: 'main' });

		expect(result.rollout?.members.map((m) => m.owner?.identifier ?? null)).toEqual([
			OWNER_USER.identifier,
			ADMIN_USER.identifier,
			null,
		]);
	});

	// A machine whose owner row is gone is reported `null` rather than dropped, exactly
	// as the roster and both fan-out reports report one.
	it('reports an owner the users read did not carry as null', async () => {
		listUsers.mockResolvedValue([ADMIN_USER]);
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await admin.startFleetUpdateForInstallation({ target: 'main' });

		expect(result.rollout?.members[0]?.owner).toBeNull();
	});

	// Refused outright, never narrowed to the caller's own machines — the reasoning
	// `requestUpdateForInstallation` records, applied to the staged form.
	it('refuses a non-administrator with FORBIDDEN and stages nothing', async () => {
		await expect(owner.startFleetUpdateForInstallation({ target: 'main' })).rejects.toThrowError(
			expect.objectContaining({ code: 'FORBIDDEN' }),
		);
		expect(startRollout).not.toHaveBeenCalled();
	});

	// The same refusal on the read, worded the same way: one caller is never refused
	// two different ways on the same screen.
	it('refuses a non-administrator the status read too', async () => {
		await expect(owner.fleetUpdateStatusForInstallation()).rejects.toThrowError(
			expect.objectContaining({
				code: 'FORBIDDEN',
				message: expect.stringContaining('instance administrators only'),
			}),
		);
		expect(getInstallationRollout).not.toHaveBeenCalled();
	});

	it('reports an advance rather than an error when one is already under way', async () => {
		startRollout.mockResolvedValue({ outcome: 'advanced', view: view() });

		await expect(admin.startFleetUpdateForInstallation({ target: 'main' })).resolves.toMatchObject({
			action: 'advanced',
		});
	});

	it('is CONFLICT for a different target mid-move, naming the status procedure', async () => {
		startRollout.mockResolvedValue({ outcome: 'conflict', view: view() });

		await expect(
			admin.startFleetUpdateForInstallation({ target: 'fix/hotfix' }),
		).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining('workers.fleetUpdateStatusForInstallation'),
			}),
		);
	});

	// The other `CONFLICT`: an installation-wide rollout names every machine, so it
	// overlaps any owner's rollout and the two cannot run at once.
	it('is CONFLICT while an owner-scoped rollout is in progress', async () => {
		startRollout.mockResolvedValue({
			outcome: 'blocked-by-other-scope',
			view: view({ scope: 'owner', requestedByUserId: OWNER_ID }),
		});

		await expect(admin.startFleetUpdateForInstallation({ target: 'main' })).rejects.toThrowError(
			expect.objectContaining({
				code: 'CONFLICT',
				message: expect.stringContaining('cannot run at once'),
			}),
		);
	});

	// The grammar is the security boundary — the value ends up handed to `git` on
	// unattended machines — so it is checked before anything is staged.
	it.each([
		['a URL', 'https://example.com/evil.git'],
		['a shell fragment', 'main; rm -rf /'],
		['a git option', '--upload-pack=curl'],
	])('rejects %s as a target with BAD_REQUEST, staging nothing', async (_what, target) => {
		await expect(admin.startFleetUpdateForInstallation({ target })).rejects.toThrowError(
			expect.objectContaining({ code: 'BAD_REQUEST' }),
		);
		expect(startRollout).not.toHaveBeenCalled();
	});

	it('answers an installation with no machines honestly, not with an error', async () => {
		startRollout.mockResolvedValue({ outcome: 'no-machines' });

		await expect(admin.startFleetUpdateForInstallation({ target: 'main' })).resolves.toEqual({
			action: 'no-machines',
			target: 'main',
			rollout: null,
		});
	});

	it('answers an installation already on the target commit with no rollout at all', async () => {
		startRollout.mockResolvedValue({ outcome: 'all-current' });

		await expect(admin.startFleetUpdateForInstallation({ target: 'eb9b79e' })).resolves.toEqual({
			action: 'all-current',
			target: 'eb9b79e',
			rollout: null,
		});
	});

	it('reads the latest installation rollout without advancing anything', async () => {
		getInstallationRollout.mockResolvedValue(
			view({ status: 'halted', haltReason: "worker 'root-box' reported failed: npm ci exited 1" }),
		);

		const result = await admin.fleetUpdateStatusForInstallation();

		expect(getInstallationRollout).toHaveBeenCalledOnce();
		expect(startRollout).not.toHaveBeenCalled();
		expect(result.rollout).toMatchObject({ status: 'halted' });
		expect(result.rollout?.members[1]?.owner?.identifier).toBe(ADMIN_USER.identifier);
	});

	it('answers null when no installation-wide rollout has ever run', async () => {
		getInstallationRollout.mockResolvedValue(null);

		await expect(admin.fleetUpdateStatusForInstallation()).resolves.toEqual({ rollout: null });
		// Nothing to label, so the installation's users are never read.
		expect(listUsers).not.toHaveBeenCalled();
	});

	// The same explicit ISO treatment every other timestamp on this router gets.
	it('serialises the rollout’s and every member’s instants as ISO strings', async () => {
		startRollout.mockResolvedValue({ outcome: 'started', view: view() });

		const result = await admin.startFleetUpdateForInstallation({ target: 'main' });

		expect(result.rollout).toMatchObject({
			createdAt: '2026-09-13T11:00:00.000Z',
			updatedAt: '2026-09-13T11:20:00.000Z',
		});
		expect(result.rollout?.members[0]).toMatchObject({ signalledAt: null, settledAt: null });
	});
});

describe('workers.setDeclaredCapabilities (owner-only, no instanceAdmin override, issue #787)', () => {
	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(declareWorkerCapabilities).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(declareWorkerCapabilities).not.toHaveBeenCalled();
	});

	// The declaration is a statement about someone's own machine, so it admits no
	// layer-1 override — exactly like `rename`, unlike `enroll`.
	it('hides another owner’s worker from an instanceAdmin too', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		await expect(
			admin.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(declareWorkerCapabilities).not.toHaveBeenCalled();
	});

	it('lets the owner declare a CLI set on their own worker', async () => {
		getWorker.mockResolvedValue(makeWorker());
		declareWorkerCapabilities.mockResolvedValue(
			makeWorker({ capabilities: ['claude'], declaredCapabilities: ['claude'] }),
		);

		const result = await owner.setDeclaredCapabilities({
			workerId: WORKER_ID,
			capabilities: ['claude'],
		});

		expect(result.declaredCapabilities).toEqual(['claude']);
		expect(declareWorkerCapabilities).toHaveBeenCalledWith(WORKER_ID, ['claude']);
	});

	it('clears the declaration when passed null', async () => {
		getWorker.mockResolvedValue(makeWorker());
		declareWorkerCapabilities.mockResolvedValue(makeWorker({ declaredCapabilities: null }));

		await owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: null });

		expect(declareWorkerCapabilities).toHaveBeenCalledWith(WORKER_ID, null);
	});

	it('is NOT_FOUND when the worker disappears between the check and the write', async () => {
		getWorker.mockResolvedValue(makeWorker());
		declareWorkerCapabilities.mockResolvedValue(undefined);

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['claude'] }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
	});

	// The same status the handshake answers this rule with.
	it('translates a set an active enrollment still needs to CONFLICT', async () => {
		getWorker.mockResolvedValue(makeWorker());
		declareWorkerCapabilities.mockRejectedValue(
			new WorkerCapabilityReductionError(WORKER_ID, ['codex']),
		);

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['claude'] }),
		).rejects.toThrowError(
			expect.objectContaining({ code: 'CONFLICT', message: expect.stringContaining('codex') }),
		);
	});

	it('translates a set naming an unprobed CLI to BAD_REQUEST', async () => {
		getWorker.mockResolvedValue(makeWorker());
		declareWorkerCapabilities.mockRejectedValue(
			new WorkerCapabilityNotProbedError(WORKER_ID, ['antigravity'], ['claude']),
		);

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: ['antigravity'] }),
		).rejects.toThrowError(
			expect.objectContaining({
				code: 'BAD_REQUEST',
				message: expect.stringContaining('antigravity'),
			}),
		);
	});

	it('rejects an empty set before it reaches the service — clearing is `null`, not `[]`', async () => {
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.setDeclaredCapabilities({ workerId: WORKER_ID, capabilities: [] }),
		).rejects.toThrow();
		expect(declareWorkerCapabilities).not.toHaveBeenCalled();
	});

	it('rejects a CLI outside the harness vocabulary before it reaches the service', async () => {
		getWorker.mockResolvedValue(makeWorker());

		await expect(
			owner.setDeclaredCapabilities({
				workerId: WORKER_ID,
				capabilities: ['gemini'] as unknown as ['claude'],
			}),
		).rejects.toThrow();
		expect(declareWorkerCapabilities).not.toHaveBeenCalled();
	});
});

describe('workers.rename (owner-only, no instanceAdmin override)', () => {
	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(
			owner.rename({ workerId: WORKER_ID, displayName: 'new-name' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(renameWorker).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(
			owner.rename({ workerId: WORKER_ID, displayName: 'new-name' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(renameWorker).not.toHaveBeenCalled();
	});

	it('hides another owner’s worker from an instanceAdmin too — unlike enroll, no override', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		await expect(
			admin.rename({ workerId: WORKER_ID, displayName: 'new-name' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
		expect(renameWorker).not.toHaveBeenCalled();
	});

	it('lets the owner rename their own worker', async () => {
		getWorker.mockResolvedValue(makeWorker());
		renameWorker.mockResolvedValue(makeWorker({ displayName: 'new-name' }));

		const result = await owner.rename({ workerId: WORKER_ID, displayName: 'new-name' });

		expect(result.displayName).toBe('new-name');
		expect(renameWorker).toHaveBeenCalledWith(WORKER_ID, 'new-name');
	});

	it('translates a duplicate name (23505) to CONFLICT', async () => {
		getWorker.mockResolvedValue(makeWorker());
		renameWorker.mockRejectedValue(Object.assign(new Error('dup'), { code: '23505' }));

		await expect(
			owner.rename({ workerId: WORKER_ID, displayName: 'new-name' }),
		).rejects.toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
	});

	it('rejects an empty display name before it reaches the service', async () => {
		getWorker.mockResolvedValue(makeWorker());

		await expect(owner.rename({ workerId: WORKER_ID, displayName: '  ' })).rejects.toThrow();
		expect(renameWorker).not.toHaveBeenCalled();
	});
});

describe('workers.remove (owner or instanceAdmin deregistration, issues #789/#1413)', () => {
	it('is NOT_FOUND for an unknown worker', async () => {
		getWorker.mockResolvedValue(undefined);

		await expect(owner.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(owner.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('lets an instanceAdmin remove another user’s worker', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		const result = await admin.remove({ workerId: WORKER_ID });

		expect(result).toEqual({ workerId: WORKER_ID });
		expect(removeWorker).toHaveBeenCalledWith(WORKER_ID);
	});

	it('refuses an instanceAdmin while the machine is busy (CONFLICT), without deleting', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-1' });

		await expect(admin.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'CONFLICT' }),
		);
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('lets the owner delete their own worker', async () => {
		getWorker.mockResolvedValue(makeWorker());

		const result = await owner.remove({ workerId: WORKER_ID });

		expect(result).toEqual({ workerId: WORKER_ID });
		expect(removeWorker).toHaveBeenCalledWith(WORKER_ID);
	});

	it('refuses while the machine is executing a run (CONFLICT), without deleting', async () => {
		getWorker.mockResolvedValue(makeWorker());
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-1' });

		await expect(owner.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'CONFLICT' }),
		);
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('refuses an expired-session worker when it still has an unexpired dispatch claim', async () => {
		getWorker.mockResolvedValue(makeWorker());
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-1' });

		await expect(owner.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'CONFLICT' }),
		);
		expect(removeWorker).not.toHaveBeenCalled();
	});

	// Merely being connected is not a reason to refuse: the session row cascades and
	// the daemon's next reconnect fails on a credential that no longer resolves,
	// which is exactly what retiring a machine means.
	it('deletes a connected but idle machine', async () => {
		getWorker.mockResolvedValue(makeWorker());
		deriveWorkerRunState.mockResolvedValue({ busy: false, currentRunId: null });

		await owner.remove({ workerId: WORKER_ID });

		expect(removeWorker).toHaveBeenCalledWith(WORKER_ID);
	});

	it('translates a row that vanished under it to NOT_FOUND', async () => {
		getWorker.mockResolvedValue(makeWorker());
		removeWorker.mockResolvedValue(false);

		await expect(owner.remove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
	});
});

describe('workers.previewRemove (the worker_remove dry run, issue #1413)', () => {
	it('plans the owner’s removal of an idle machine without deleting', async () => {
		getWorker.mockResolvedValue(makeWorker());
		deriveWorkerRunState.mockResolvedValue({ busy: false, currentRunId: null });

		const plan = await owner.previewRemove({ workerId: WORKER_ID });

		expect(plan).toMatchObject({
			workerId: WORKER_ID,
			ownerUserId: OWNER_ID,
			busy: false,
			currentRunId: null,
			change: 'remove',
		});
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('plans an instanceAdmin’s removal of another user’s worker', async () => {
		const admin = workersRouter.createCaller({ user: ADMIN_USER });
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OWNER_ID }));

		const plan = await admin.previewRemove({ workerId: WORKER_ID });

		expect(plan).toMatchObject({ workerId: WORKER_ID, change: 'remove' });
		expect(removeWorker).not.toHaveBeenCalled();
	});

	it('hides a worker the caller does not own (NOT_FOUND)', async () => {
		getWorker.mockResolvedValue(makeWorker({ ownerUserId: OTHER_ID }));

		await expect(owner.previewRemove({ workerId: WORKER_ID })).rejects.toThrowError(
			expect.objectContaining({ code: 'NOT_FOUND' }),
		);
	});

	it('reports a busy machine as refused-busy rather than throwing', async () => {
		getWorker.mockResolvedValue(makeWorker());
		deriveWorkerRunState.mockResolvedValue({ busy: true, currentRunId: 'run-1' });

		const plan = await owner.previewRemove({ workerId: WORKER_ID });

		expect(plan).toMatchObject({ busy: true, currentRunId: 'run-1', change: 'refused-busy' });
		expect(removeWorker).not.toHaveBeenCalled();
	});
});
